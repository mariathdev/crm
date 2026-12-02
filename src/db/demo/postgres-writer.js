import { createHmac, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { RequestError, writeAuthorizedInboxEvent } from '../../http/utils.js';
import { InvalidContactIdentifier } from '../../leads/contacts.js';
import { canAccessLead, hasPermission } from '../../auth/permissions.js';
import { renderLocalWorkflowMessage } from '../../workflow/index.js';
import { localWorkflowPlan } from '../../../web/workflow-local-plan.js';
import { postgresTransport } from '../core/transport.js';
import { assertSyntheticWriterProfile } from '../core/deployment-profile.js';
import { assertEmptyValidationWorkspace, confirmValidationProvision, vpsValidationIdentity } from '../core/validation-provision.js';
import { createContactMessageRepository } from '../contacts/messages.js';
import { createInboxContactAuthority } from '../inbox/contact-authority.js';
import { createInboxContactStageMoves } from '../inbox/contact-stage-moves.js';
import { createInboxNativeHandling } from '../inbox/native-handling.js';
import { createInboxContactAddresses, isNativeContactSource, nativeDemoContactSource, supportsContactAddress } from '../inbox/contact-addresses.js';
import { canonicalEmail, createInboxCanonicalEmailIndex } from '../inbox/canonical-email.js';
import { readLegacyInboxAuthority } from '../legacy/inbox-authority.js';
import { createEmailMailboxDirectory } from '../email/mailbox-directory.js';
import { createArchivedEmailReader, pageEmailHistory } from '../email/messages.js';
import { createEmailOutbound, syntheticEmailMailbox, syntheticOutboundAddress, validateEmailOutbound } from '../email/outbound.js';
import { createRecordEncryption } from '../core/record-encryption.js';
import { verifyEmailImapRestore } from '../email/imap-receipt-proof.js';
import { createEmailImapInbound } from '../email/imap-inbound.js';
import { createEmailImapHistory } from '../email/imap-history.js';
import { validationImapAccountId } from '../email/imap-validation-profile.js';
import { canReadMailbox } from '../../workspace/service-access.js';
import { createArchivedEmailAttachments } from '../email/attachments.js';
import { readOfflineWhatsAppCatalog } from '../whatsapp/channels.js';
import { createWhatsAppManualDelivery } from '../whatsapp/manual-delivery.js';
import { createWhatsAppChannelConfiguration } from '../whatsapp/channel-configuration.js';
import { createPostgresWhatsAppAuth } from '../whatsapp/postgres-auth.js';
import { createPostgresOAuthAuthorizationState } from '../oauth/authorization-state.js';
import { createOAuthExchangeAttempts } from '../oauth/exchange-attempts.js';
import { createOAuthValidationGrants } from '../oauth/validation-grants.js';
import { syntheticOAuthCalendarsPath } from '../oauth/validation-provider.js';
import { createWhatsAppInboxProjector, createWhatsAppInboundReceipts } from '../whatsapp/inbound-receipts.js';
import { readArchivedAdConfig } from '../ads/config.js';
import { createAdConversionIntents } from '../ads/intents.js';
import { createAdConversionDispatch } from '../ads/dispatch.js';
import { isSyntheticConversionClick } from '../ads/relay.js';
import { readLinkedAdDeliveries } from '../ads/deliveries.js';
import { createOperationTaskRepository } from '../operations/tasks.js';
import { createOperationAlertRepository } from '../operations/alerts.js';
import { createOperationTaskRecords } from '../operations/task-records.js';
import { createOperationTaskNotifications } from '../operations/task-notifications.js';
import { createCalendarEventRepository } from '../calendar/events.js';
import { createMeetingTranscriptRepository } from '../meetings/transcripts.js';
import { createOperationCalendarRecords } from '../operations/calendar-records.js';
import { createCalendarEffectDispatch } from '../calendar/effect-dispatch.js';
import { createCalendarEffectOutbox } from '../calendar/effect-outbox.js';
import { createOperationCalendarEvents } from '../operations/calendar-events.js';
import { createCompanyArchive } from '../company/archive.js';
import { createOperationCompanyProfile } from '../operations/company-profile.js';
import { createOperationCompanyMaterials } from '../operations/company-materials.js';
import { deterministicImportBatchId } from '../import/batches.js';
import { readArchivedWorkflowDirectory } from '../workflow/definitions.js';
import { readArchivedWorkflowHistory } from '../workflow/runs.js';
import { createWorkflowHttpDispatch } from '../workflow/http-dispatch.js';
import { createWorkflowHttpOutbox } from '../workflow/http-outbox.js';
import { createOperationWorkflowDrafts } from '../operations/workflow-drafts.js';
import { unavailableWorkflowInput, workflowInputCommandId } from '../workflow/input-validation-profile.js';
import { createOperationCampaigns } from '../operations/campaigns.js';
import { createOperationCampaignDispatch } from '../operations/campaign-dispatch.js';
import { createCampaignArchive } from '../campaigns/archive.js';
import { createCampaignArchiveTransit } from '../campaigns/archive-transit.js';
import { readLegacyCampaignSnapshot } from '../legacy/campaign-source.js';
import { inspectAcceptedLegacyInbox } from '../legacy/inventory.js';
import { createSavedReply, readSavedReplyAttachment, readSavedReplyLibrary, readSavedReplyReceipt, retireSavedReply } from '../operations/saved-replies.js';
import { createInboxContactDisplay } from '../inbox/contact-display.js';
import { createInboxContactAttribution } from '../inbox/contact-attribution.js';
import { createInboxContactFirstSales } from '../inbox/contact-first-sales.js';
import { createInboxMediaRefs, readLegacyMediaReservationIds } from '../inbox/media-refs.js';
import { createInboxScheduleHistory } from '../inbox/schedule-history.js';
import { legacyDemoScheduleHistory } from './legacy-schedules.js';
import { createPipelineCatalogRepository, operationalPipelineCatalog } from '../pipelines/catalog.js';
import { readArchivedPipelineRules } from '../pipelines/rules.js';
import { checkedRoutingRules, choosePipeline } from '../../pipelines/routing.js';
import { createOperationPipelineRouting } from '../operations/pipeline-routing.js';
import { createOperationPipelineActivation, pipelineActivationView } from '../operations/pipeline-activation.js';
import { createLeadPipelineLinkRepository } from '../pipelines/lead-links.js';
import { postgresRecordId, withPostgresTransaction, withWorkspaceTransaction } from '../core/postgres.js';
import { createDurableManualSend } from '../send/durable-manual.js';
import { createManualSendAuthorization } from '../send/manual-worker.js';
import { createSendIntentRepository } from '../send/intents.js';
import { demoMediaId, demoProviderReference, restoreDemoHistory } from './history-rollback.js';
import { createFilesystemAttachmentStore, createMessageAttachmentRepository } from '../inbox/message-attachments.js';
import { isLegacyAttachmentMetadata, targetAttachmentId } from '../legacy/history.js';
import { createSendMediaStore } from '../send/media.js';
import { createAuthSessionRepository } from '../auth/sessions.js';
import { createDemoPostgresAuth } from './postgres-auth.js';
import { createDemoAuthIdentity } from './auth-identity.js';
import { createPostgresInvitations } from '../auth/invitations.js';
import { createEmailRecoveryRequests } from '../auth/recovery-requests.js';
import { createPrivateBootstrapDelivery } from '../../auth/bootstrap.js';
import { applyDemoLegacyIdentityReturn, readDemoLegacyIdentity } from './legacy-identity.js';
import { createDemoWebAuthn, importDemoWebAuthnCredentials, prepareDemoWebAuthnPolicy } from './webauthn.js';
import { reportCommercialEvents } from '../commercial/dashboard.js';

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const reads = new Set(['/api/auth/status', '/api/auth/me', '/api/auth/connected', '/api/accounts', '/api/permissions',
  '/api/team', '/api/team/directory', '/api/events', '/api/channels', '/api/channel', '/api/contact-tools', '/api/workspace-context',
  '/api/dashboard', '/api/dashboard/export', '/api/dashboard/export.pdf', '/api/ads-conversions', '/api/ads-conversions/deliveries']);
const writes = new Set(['/api/auth/login', '/api/auth/logout', '/api/accounts', '/api/accounts/switch']);
const unavailable = () => new RequestError(409, 'Operação fora do ensaio de escrita no PostgreSQL.');
const leadEmail = contact => canonicalEmail(contact?.email || (contact?.channel==='email' ? contact.address : ''));
function archivedParticipants(message) {
  return message.direction==='in' ? message.from : message.to;
}
function archivedCounterparties(message) {
  const addresses = new Set(archivedParticipants(message).map(({address})=>canonicalEmail(address)).filter(Boolean));
  addresses.delete(canonicalEmail(message.archiveMailboxEmail));
  return addresses;
}

export async function openDemoPostgresWriter({ directory, setting, bindAddress, whatsappEnabled, publicOrigin, mfaOrigin, ownerEmail,
  requireTls = false, captureInvitations = false, invitationRelay, recoveryRelay, outboundRelay, provisionedOutbound, conversionCurrency, conversionRelay, imapValidation, oauthValidation, whatsappValidationAdapter, calendarValidationDestination, calendarValidationRelay, workflowValidationTarget, workflowValidationRelay, workflowInputScope, workflowInbox,
  vpsValidation = false }) {
  if (![undefined, '0', '1'].includes(setting)) throw new Error('CRM_DEMO_POSTGRES deve ser 0 ou 1.');
  const filename = join(directory, 'postgres-demo-writer.json');
  const file = await lstat(filename).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (setting !== '1') {
    if (file) throw new Error('O diretório está reservado ao escritor PostgreSQL de demonstração.');
    return null;
  }
  if (process.platform !== 'linux') throw new Error('O escritor PostgreSQL exige Linux.');
  assertSyntheticWriterProfile({ bindAddress, whatsappEnabled, publicOrigin, mfaOrigin, ownerEmail,
    requireTls, captureInvitations, invitationRelay, recoveryRelay, outboundRelay:outboundRelay||provisionedOutbound, conversionCurrency, conversionRelay, imapValidation, oauthValidation, whatsappValidationAdapter, calendarValidationDestination, workflowValidationTarget, workflowInputEnabled:Boolean(workflowInputScope), workflowInbox, vpsValidation });
  if (whatsappValidationAdapter !== undefined && typeof whatsappValidationAdapter !== 'function') {
    throw new TypeError('Informe o registro de sockets de validação.');
  }
  if (calendarValidationDestination !== undefined && typeof calendarValidationDestination !== 'function') {
    throw new TypeError('Informe o destino de agenda de validação.');
  }
  if (calendarValidationRelay !== undefined && (typeof calendarValidationRelay !== 'function' || !calendarValidationDestination)) {
    throw new TypeError('Informe o transporte e o destino de agenda de validação.');
  }
  if (workflowValidationTarget !== undefined && typeof workflowValidationTarget !== 'function') {
    throw new TypeError('Informe o destino de automação de validação.');
  }
  if (workflowValidationRelay !== undefined && (typeof workflowValidationRelay !== 'function' || !workflowValidationTarget)) {
    throw new TypeError('O receptor da automação exige um destino de validação.');
  }
  if (provisionedOutbound !== undefined && (!imapValidation || !mfaOrigin?.hostname?.endsWith('.test') ||
    provisionedOutbound?.workspaceId!==imapValidation.workspaceId || provisionedOutbound?.accountId!==imapValidation.mailbox.id ||
    !/^[a-f0-9]{64}$/.test(provisionedOutbound?.revision??'') || typeof provisionedOutbound?.send!=='function')) {
    throw new TypeError('O relay provisionado exige a mesma caixa IMAP e o perfil de validação.');
  }
  if (!file?.isFile() || file.nlink !== 1 || file.size > 8192 || (process.platform !== 'win32'
    && (file.uid !== process.getuid() || (file.mode & 0o077)))) throw new Error('Provisione o arquivo privado do escritor de demonstração.');
  let configuration;
  try {
    const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (opened.dev !== file.dev || opened.ino !== file.ino || opened.mode !== file.mode || opened.size !== file.size) {
        throw new Error('O arquivo privado mudou.');
      }
      configuration = JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
  }
  catch { throw new Error('Configuração inválida do escritor de demonstração.'); }
  const { host, port, database, password, secret, keyId, objectDirectory, webAuthnEnrollment, tls, campaignArchiveTransit } = configuration ?? {};
  if (![host, database, keyId].every(value => typeof value === 'string' && idPattern.test(value))
    || !Number.isInteger(port) || port < 1 || port > 65535 || typeof password !== 'string' || !password
    || typeof secret !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(secret)
    || (webAuthnEnrollment !== undefined && webAuthnEnrollment !== 'synthetic')) {
    throw new Error('Configuração inválida do escritor de demonstração.');
  }
  const transport = await postgresTransport(host, tls, requireTls);
  let store, stagingStore;
  if (objectDirectory !== undefined) {
    if (typeof objectDirectory !== 'string' || !isAbsolute(objectDirectory)) throw new Error('Informe o volume privado de objetos.');
    store = await createFilesystemAttachmentStore(objectDirectory);
    const stagingDirectory = join(objectDirectory, 'outgoing');
    await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });
    stagingStore = await createFilesystemAttachmentStore(stagingDirectory);
  }

  const connection = { host, port, database, user: 'crm_runtime', password, connectionTimeoutMillis: 5000, statement_timeout: 15000,
    ...transport };
  const pool = new pg.Pool({ ...connection, max: 1, application_name: 'follow-leadz-demo-writer' });
  let holder;
  try {
    holder = await pool.connect();
    const { rows: [lock] } = await holder.query(
      "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer', 0)) AS acquired");
    if (!lock.acquired) throw new Error('Escritor concorrente.');
    await holder.query('SELECT 1 FROM crm.send_intents LIMIT 0');
    await holder.query('SELECT 1 FROM crm.manual_send_restore_holds LIMIT 0');
    await holder.query('SELECT legacy_schedule_id FROM crm.manual_scheduled_sends LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_contact_authority LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_contact_assignments LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_contact_stage_moves LIMIT 0');
    await holder.query('SELECT email_origin_batch_id, initial_attribution_command_id FROM crm.inbox_contact_addresses LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_canonical_contact_emails LIMIT 0');
    await holder.query('SELECT mailbox_account_id,reply_context_id FROM crm.email_outbound_attempts LIMIT 0');
    await holder.query('SELECT 1 FROM crm.email_mailbox_directory LIMIT 0');
    await holder.query('SELECT 1 FROM crm.email_messages LIMIT 0');
    await holder.query('SELECT reserved_at FROM crm.email_outbound_attempts LIMIT 0');
    await holder.query('SELECT id,linked_contact_id FROM crm.email_imap_history LIMIT 0');
    await holder.query('SELECT email_imap_origin_id FROM crm.inbox_contact_addresses LIMIT 0');
    await holder.query('SELECT 1 FROM crm.email_contact_authority LIMIT 0');
    await holder.query('SELECT 1 FROM crm.email_archived_lead_links LIMIT 0');
    await holder.query('SELECT 1 FROM crm.whatsapp_channel_configuration LIMIT 0');
    await holder.query('SELECT 1 FROM crm.whatsapp_session_state LIMIT 0');
    await holder.query('SELECT 1 FROM crm.whatsapp_session_keys LIMIT 0');
    await holder.query('SELECT 1 FROM crm.whatsapp_inbound_pins LIMIT 0');
    await holder.query('SELECT message_id,contact_id FROM crm.whatsapp_inbound_receipts LIMIT 0');
    await holder.query('SELECT 1 FROM crm.oauth_authorization_states LIMIT 0');
    await holder.query('SELECT grant_id FROM crm.oauth_exchange_attempts LIMIT 0');
    await holder.query('SELECT publication_id FROM crm.operation_calendar_event_revisions LIMIT 0');
    await holder.query('SELECT 1 FROM crm.calendar_effect_outbox LIMIT 0');
    await holder.query('SELECT 1 FROM crm.calendar_effect_attempts LIMIT 0');
    await holder.query('SELECT publication_id,inbound_message_id,webhook_wait FROM crm.operation_workflow_local_runs LIMIT 0');
    await holder.query('SELECT attempt_id FROM crm.workflow_http_outbox LIMIT 0');
    await holder.query('SELECT 1 FROM crm.oauth_validation_grants LIMIT 0');
    await holder.query('SELECT 1 FROM crm.email_attachment_directory LIMIT 0');
    await holder.query('SELECT 1 FROM crm.operation_task_records LIMIT 0');
    await holder.query('SELECT 1 FROM crm.operation_task_notifications LIMIT 0');
    await holder.query('SELECT 1 FROM crm.operation_calendar_ics_keys LIMIT 0');
    await holder.query('SELECT 1 FROM crm.operation_task_notification_reads LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_media_refs LIMIT 0');
    await holder.query('SELECT 1 FROM crm.auth_sessions LIMIT 0');
    await holder.query('SELECT 1 FROM crm.auth_workspace_catalog LIMIT 0');
    await holder.query('SELECT delivery_attempt_id FROM crm.auth_invitations LIMIT 0');
    await holder.query('SELECT 1 FROM crm.auth_recovery_requests LIMIT 0');
    await holder.query('SELECT 1 FROM crm.operation_campaign_drafts LIMIT 0');
    await holder.query('SELECT 1 FROM crm.operation_campaign_dispatches LIMIT 0');
    await holder.query('SELECT 1 FROM crm.campaign_archives LIMIT 0');
    await holder.query('SELECT 1 FROM crm.campaign_archive_steps LIMIT 0');
    await holder.query('SELECT 1 FROM crm.campaign_archive_audiences LIMIT 0');
    await holder.query('SELECT 1 FROM crm.campaign_archive_pins LIMIT 0');
    await holder.query('SELECT campaign_intent_id FROM crm.messages LIMIT 0');
    await holder.query('SELECT 1 FROM crm.operation_saved_reply_retirement_state LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_contact_handoff_revisions LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_contact_handoff_state LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_contact_attribution_state LIMIT 0');
    await holder.query('SELECT sale_id FROM crm.inbox_contact_first_sales LIMIT 0');
    await holder.query('SELECT sale_id FROM crm.ad_conversion_intents LIMIT 0');
    await holder.query('SELECT sale_id FROM crm.ad_conversion_relay_attempts LIMIT 0');
    await holder.query('SELECT stage_step, message_id FROM crm.operation_workflow_local_runs LIMIT 0');
    await holder.query('SELECT inbound_message_id,webhook_wait FROM crm.operation_workflow_local_waits LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_restore_suppressions LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_contact_oppositions LIMIT 0');
    await holder.query('SELECT command_id,command_actor_id FROM crm.inbox_postgres_inbound LIMIT 0');
    await holder.query('SELECT generation FROM crm.workflow_wait_restore_holds LIMIT 0');
    await holder.query('SELECT 1 FROM crm.workflow_wait_restore_resumes LIMIT 0');
    const workflowConstraints = await holder.query(`SELECT 1 FROM pg_catalog.pg_constraint
      WHERE convalidated AND (
        conrelid='crm.operation_workflow_local_runs'::regclass AND conname IN
          ('operation_workflow_local_run_publication_check','workflow_run_required_publication_fk')
        OR conrelid='crm.workflow_http_outbox'::regclass AND conname IN
          ('workflow_http_run_fk','workflow_http_attempt_state')
      )`);
    if (workflowConstraints.rowCount!==4) throw Object.assign(new Error('Aplique a migração das execuções de automação.'),
      { code: 'POSTGRES_MIGRATION_REQUIRED' });
    await holder.query('SELECT 1 FROM crm.operation_pipeline_routing_drafts LIMIT 0');
    await holder.query('SELECT 1 FROM crm.operation_pipeline_activation_heads LIMIT 0');
    await holder.query('SELECT 1 FROM crm.inbox_native_handling_sessions LIMIT 0');
    await prepareDemoWebAuthnPolicy(holder, mfaOrigin?.origin);
  } catch (error) {
    holder?.release(true);
    await pool.end();
    if (error?.code === 'POSTGRES_MIGRATION_REQUIRED') throw error;
    throw new Error('O escritor PostgreSQL de demonstração não obteve acesso exclusivo.');
  }
  const lost = () => {
    console.error('O escritor de demonstração perdeu a conexão exclusiva.');
    process.exit(1);
  };
  holder.once('error', lost);
  holder.once('end', lost);
  const authPool = new pg.Pool({ ...connection, max: 3, application_name: 'follow-leadz-demo-auth' });
  authPool.on('error', error => console.error('Falha em uma conexão de autenticação ociosa.', error.code || ''));
  const reportPool = new pg.Pool({ ...connection, max: 2, connectionTimeoutMillis: 1200, statement_timeout: 2500,
    query_timeout: 3500, application_name: 'follow-leadz-demo-reports' });
  reportPool.on('error', error => console.error('Falha em uma conexão de relatórios ociosa.', error.code || ''));
  // Every transaction uses the same PostgreSQL session that owns the writer lock.
  let previous = Promise.resolve();
  const writerPool = { async connect() {
    const waiting = previous;
    const released = Promise.withResolvers();
    previous = released.promise;
    await waiting;
    return {
      query: (sql, values) => holder.query(sql, values),
      release(discard) {
        if (discard) lost();
        released.resolve();
      }
    };
  } };

  const master = Buffer.from(secret, 'base64url');
  const keyFor = ({ workspaceId, purpose }) => createHmac('sha256', master).update(`${workspaceId}/${purpose}`).digest();
  const keyProvider = { getActiveKey: scope => ({ id: keyId, key: keyFor(scope) }),
    getKey: scope => scope.keyId === keyId ? keyFor(scope) : undefined };
  let archiveKeyProvider = keyProvider;
  const archiveCatalogPool = campaignArchiveTransit === undefined ? null : new pg.Pool({ ...connection, max: 2,
    connectionTimeoutMillis: 1200, statement_timeout: 2000, query_timeout: 2500, application_name: 'follow-leadz-campaign-archive-keys' });
  archiveCatalogPool?.on('error', error => console.error('Falha em uma conexão ociosa do catálogo de chaves.', error.code || ''));
  async function closeRuntime() {
    archiveKeyProvider.close?.();
    holder.removeListener('error', lost);
    holder.removeListener('end', lost);
    holder.release(true);
    try { await Promise.all([pool.end(), authPool.end(), reportPool.end(), archiveCatalogPool?.end()]); }
    finally { master.fill(0); }
  }
  if (archiveCatalogPool) {
    try {
      archiveKeyProvider = await createCampaignArchiveTransit(campaignArchiveTransit,
        { pool: archiveCatalogPool, localProvider: keyProvider, localKeyId: keyId });
    } catch (error) {
      await closeRuntime();
      throw error;
    }
  }
  const catalogs = createPipelineCatalogRepository({ pool: writerPool, keyProvider });
  const authIdentity = createDemoAuthIdentity({ pool: authPool, writePool: writerPool, keyProvider, directory, ownerEmail,
    assertWorkspaceSeed: catalogs.assertWorkspaceSeedInTransaction });
  const campaigns = createOperationCampaigns({ keyProvider });
  const campaignDispatch = createOperationCampaignDispatch({ pool: writerPool, keyProvider });
  const campaignArchive = createCampaignArchive({ pool: writerPool, keyProvider: archiveKeyProvider });
  const repository = createContactMessageRepository({ pool: writerPool, keyProvider, readLookupKeyIds: () => [keyId] });
  const canonicalEmails = createInboxCanonicalEmailIndex({ keyProvider, readLookupKeyIds:() => [keyId],
    readContact:repository.readContactInTransaction });
  const authority = createInboxContactAuthority({ pool: writerPool, keyProvider });
  const stageMoves = createInboxContactStageMoves({ pool: writerPool, keyProvider });
  const handling = createInboxNativeHandling(keyProvider);
  const contactAddresses = createInboxContactAddresses(keyProvider);
  const emailDirectory = createEmailMailboxDirectory(keyProvider);
  const archivedEmail = createArchivedEmailReader(keyProvider);
  const dispatchOutbound = outboundRelay || provisionedOutbound ? (command,beforeSmtp) => {
    if(command.accountId===syntheticEmailMailbox.id && command.mailboxRevision===undefined && outboundRelay) return outboundRelay(command);
    if(command.workspaceId===provisionedOutbound?.workspaceId && command.accountId===provisionedOutbound.accountId &&
      command.mailboxRevision===provisionedOutbound.revision) return provisionedOutbound.send(command,beforeSmtp);
    throw new Error('O relay da caixa foi alterado.');
  } : undefined;
  const outboundEmail = createEmailOutbound({ pool: writerPool, keyProvider, relay: dispatchOutbound });
  const inboundEmail = createEmailImapInbound({ pool: writerPool, keyProvider });
  const whatsappConfiguration = createWhatsAppChannelConfiguration(keyProvider);
  const oauthAuthorization = createPostgresOAuthAuthorizationState({ pool: writerPool, keyProvider });
  const oauthExchanges = createOAuthExchangeAttempts({ pool: writerPool, keyProvider });
  const oauthGrants = createOAuthValidationGrants(keyProvider);
  const whatsappInbound = createWhatsAppInboundReceipts(keyProvider);
  const whatsappSessionAuth = createPostgresWhatsAppAuth({ pool: writerPool, keyProvider,
    requireChannel: whatsappConfiguration.requireAvailable, receiveInbound: whatsappInbound.receive });
  const imapHistory = createEmailImapHistory(keyProvider, inboundEmail);
  const archivedEmailAttachments = createArchivedEmailAttachments(keyProvider);
  const archivedTasks = createOperationTaskRepository({ pool: writerPool, keyProvider });
  const archivedAlerts = createOperationAlertRepository({ pool: writerPool, keyProvider });
  const taskRecords = createOperationTaskRecords(keyProvider);
  const taskNotifications = createOperationTaskNotifications(keyProvider, taskRecords);
  const calendarArchive = createCalendarEventRepository({ pool: writerPool, keyProvider });
  const meetingArchive = createMeetingTranscriptRepository({ pool: writerPool, keyProvider });
  const calendarRecords = createOperationCalendarRecords(keyProvider);
  const calendarPublication = createCalendarEffectOutbox(keyProvider);
  const calendarEvents = createOperationCalendarEvents(keyProvider, calendarPublication);
  const calendarDispatch = createCalendarEffectDispatch({ pool:writerPool,keyProvider,outbox:calendarPublication });
  const workflowHttpOutbox=createWorkflowHttpOutbox(keyProvider);
  const dispatchWorkflowHttp=workflowValidationRelay && createWorkflowHttpDispatch({pool:writerPool,outbox:workflowHttpOutbox});
  const workflowDrafts = createOperationWorkflowDrafts(keyProvider,workflowHttpOutbox);
  const pipelineRouting = createOperationPipelineRouting(keyProvider);
  const pipelineActivation = createOperationPipelineActivation(keyProvider);
  const companyArchive = createCompanyArchive({ pool: writerPool, keyProvider });
  const companyProfiles = createOperationCompanyProfile(keyProvider);
  const companyMaterials = createOperationCompanyMaterials(keyProvider);
  const verifiedInboxArchives = new Set();
  const display = createInboxContactDisplay({ pool: writerPool, keyProvider });
  const attribution = createInboxContactAttribution({ pool:writerPool, keyProvider });
  const conversionIntents = createAdConversionIntents(keyProvider, conversionCurrency);
  const conversionDispatch = createAdConversionDispatch({ pool: writerPool, intents: conversionIntents, relay: conversionRelay });
  const firstSales = createInboxContactFirstSales(keyProvider, attribution, {
    recordConversion: conversionCurrency ? conversionIntents.record : undefined
  });
  const mediaRefs = createInboxMediaRefs({ pool: writerPool, keyProvider });
  const scheduleHistory = createInboxScheduleHistory({ pool: writerPool, keyProvider });
  const pipelineLinks = createLeadPipelineLinkRepository({ pool: writerPool, keyProvider });
  const operationalCatalogs = new Map();
  const stageHistories = new Map();
  const attachments = store && createMessageAttachmentRepository({ pool: writerPool, keyProvider, store });
  const mediaStore = stagingStore && createSendMediaStore({ store: stagingStore, keyProvider });

  return {
    async readiness() {
      try {
        await authPool.query({ text:'SELECT 1 FROM crm.inbox_contact_attribution_state LIMIT 0', query_timeout:1500 });
        return true;
      } catch { return false; }
    },
    // Authorization can run while the writer transaction waits for the current session.
    async openAuth() {
      const identity = await authIdentity.openRuntime();
      for (const { id } of identity.allWorkspaces()) {
        await outboundEmail.reconcile(id);
        await conversionDispatch.reconcile(id, true);
      }
      const sessions = createAuthSessionRepository({ pool: authPool, keyProvider });
      const emailRecovery = recoveryRelay && createEmailRecoveryRequests({ writePool: writerPool, identity, keyProvider,
        relay: recoveryRelay, canRecover: tx => mfa.canRecoverOwner(tx) });
      const mfa = mfaOrigin && createDemoWebAuthn({ originUrl: mfaOrigin, keyProvider, pool: authPool, writePool: writerPool,
        identity, sessions, emailRecovery, syntheticEnrollment: webAuthnEnrollment === 'synthetic' });
      if (emailRecovery) await emailRecovery.reclaimOnStartup();
      const invitations = captureInvitations && createPostgresInvitations({ writePool: writerPool, keyProvider, identity });
      if (invitations) await invitations.reconcileRelay();
      const privateDelivery = ({ id }) => createPrivateBootstrapDelivery(directory, { folder: 'synthetic-invitations', name: id + '.txt' });
      const captureInvitation = invitations && {
        write(invite) {
          privateDelivery(invite).write(`/invite/${invite.workspaceId}#token=${invite.token}`);
        },
        clear(invite) {
          try { privateDelivery(invite).clear(); }
          catch { console.error('Não foi possível limpar a captura privada de um convite sintético.'); }
        }
      };
      return createDemoPostgresAuth({ identity, sessions, mfa, writePool: writerPool, invitations, captureInvitation, invitationRelay, emailRecovery,
        seedWorkspace: catalogs.seedWorkspaceInTransaction,
        publishWorkspace(workspaceId, catalog) { operationalCatalogs.set(workspaceId, catalog); } });
    },
    activateWebAuthn: () => withPostgresTransaction(writerPool, tx => prepareDemoWebAuthnPolicy(tx, mfaOrigin?.origin,
      { activate: true, syntheticEnrollment: webAuthnEnrollment === 'synthetic' })),
    importAuthIdentity: () => authIdentity.importSnapshot(readDemoLegacyIdentity(directory, ownerEmail, mfaOrigin?.origin),
      (tx, snapshot) => importDemoWebAuthnCredentials(tx, snapshot, keyProvider)),
    provisionVpsValidation(seed) {
      if (!vpsValidation || webAuthnEnrollment !== 'synthetic') {
        throw Object.assign(new Error('O primeiro acesso exige o perfil sintético da VPS e inscrição WebAuthn.'), { code: 'VPS_VALIDATION_REQUIRED' });
      }
      const snapshot = vpsValidationIdentity(ownerEmail, seed);
      const [workspace] = snapshot.workspaces;
      return authIdentity.importSnapshot(snapshot, async (tx, _snapshot, { replayed }) => {
        await tx.query("SELECT pg_catalog.set_config('crm.workspace_id',$1,true)", [workspace.id]);
        await confirmValidationProvision(tx, workspace, replayed);
        const { batchId, planSha256 } = await catalogs.seedWorkspaceInTransaction(tx, workspace);
        await catalogs.assertWorkspaceSeedInTransaction(tx, { ...workspace, catalogBatchId: batchId, catalogPlanSha256: planSha256 });
        await mediaRefs.prepareForNewContact(tx, workspace.id, true);
        await scheduleHistory.prepareForNewContact(tx, workspace.id, true);
      }, { beforeFirstWrite: tx => assertEmptyValidationWorkspace(tx, workspace.id) });
    },
    async planReturnIdentity() {
      if (mfaOrigin) throw Object.assign(new Error('O retorno de credenciais WebAuthn ainda requer conciliação.'), { code: 'DEMO_WEBAUTHN_RETURN_UNAVAILABLE' });
      for (const { id } of (await authIdentity.openRuntime()).allWorkspaces()) {
        const hasCampaigns = await withWorkspaceTransaction(writerPool, id, async tx =>
          (await tx.query('SELECT 1 FROM crm.operation_campaign_drafts WHERE workspace_id=$1 LIMIT 1', [id])).rowCount === 1);
        if (hasCampaigns) throw Object.assign(new Error('Os rascunhos de campanha exigem conciliação antes do retorno.'),
          { code: 'DEMO_CAMPAIGN_RETURN_UNAVAILABLE' });
        const hasInvitations = await withWorkspaceTransaction(writerPool, id, async tx =>
          (await tx.query('SELECT 1 FROM crm.auth_invitations WHERE workspace_id=$1 LIMIT 1', [id])).rowCount === 1);
        if (hasInvitations) throw Object.assign(new Error('Os convites criados no PostgreSQL precisam ser conciliados antes de retornar.'),
          { code: 'DEMO_INVITATION_RETURN_UNAVAILABLE' });
        const hasRoutingDraft = await withWorkspaceTransaction(writerPool, id, async tx =>
          (await tx.query('SELECT 1 FROM crm.operation_pipeline_routing_drafts LIMIT 1')).rowCount === 1);
        if (hasRoutingDraft) throw Object.assign(new Error('O rascunho de distribuição precisa ser conciliado antes do retorno.'), {
          code: 'DEMO_PIPELINE_ROUTING_RETURN_UNAVAILABLE'
        });
        const hasWorkflowDrafts = await withWorkspaceTransaction(writerPool, id, async tx =>
          (await tx.query('SELECT 1 FROM crm.operation_workflow_drafts WHERE workspace_id=$1 LIMIT 1', [id])).rowCount === 1);
        if (hasWorkflowDrafts) throw Object.assign(new Error('Os rascunhos de automação gravados no PostgreSQL exigem conciliação antes do retorno.'),
          { code: 'DEMO_WORKFLOW_DRAFT_RETURN_UNAVAILABLE' });
        const hasLibraryChanges = await withWorkspaceTransaction(writerPool,id,async tx => (await tx.query(`SELECT 1 WHERE
          EXISTS (SELECT 1 FROM crm.operation_saved_replies WHERE workspace_id=$1)
          OR EXISTS (SELECT 1 FROM crm.operation_saved_reply_retirements WHERE workspace_id=$1)`,[id])).rowCount===1);
        if(hasLibraryChanges)throw Object.assign(new Error('As escritas na biblioteca exigem conciliação antes do retorno.'),
          {code:'DEMO_SAVED_REPLY_RETURN_UNAVAILABLE'});
        const hasTasks = await withWorkspaceTransaction(writerPool, id, async tx =>
          (await tx.query('SELECT 1 FROM crm.operation_task_records WHERE workspace_id=$1 LIMIT 1', [id])).rowCount === 1);
        if (hasTasks) throw Object.assign(new Error('As tarefas gravadas no PostgreSQL exigem conciliação antes de retornar.'),
          { code: 'DEMO_TASK_RETURN_UNAVAILABLE' });
        const hasCalendars = await withWorkspaceTransaction(writerPool, id, async tx =>
          (await tx.query('SELECT 1 FROM crm.operation_calendars WHERE workspace_id=$1 LIMIT 1', [id])).rowCount === 1);
        if (hasCalendars) throw Object.assign(new Error('As agendas criadas no PostgreSQL exigem conciliação antes de retornar.'),
          { code: 'DEMO_CALENDAR_RETURN_UNAVAILABLE' });
        const hasCompanyProfile=await withWorkspaceTransaction(writerPool,id,async tx=>
          (await tx.query('SELECT 1 FROM crm.operation_company_profiles WHERE workspace_id=$1',[id])).rowCount===1);
        if(hasCompanyProfile)throw Object.assign(new Error('O perfil de empresa gravado no PostgreSQL exige conciliação antes de retornar.'),
          {code:'DEMO_COMPANY_RETURN_UNAVAILABLE'});
        const hasCompanyMaterials=await withWorkspaceTransaction(writerPool,id,async tx=>(await tx.query(`SELECT 1
          WHERE EXISTS (SELECT 1 FROM crm.operation_company_material_uploads WHERE workspace_id=$1)
            OR EXISTS (SELECT 1 FROM crm.operation_company_material_removals WHERE workspace_id=$1)`,[id])).rowCount===1);
        if(hasCompanyMaterials)throw Object.assign(new Error('Os materiais gravados no PostgreSQL exigem conciliação antes de retornar.'),
          {code:'DEMO_COMPANY_MATERIAL_RETURN_UNAVAILABLE'});
        const changedContacts = await withWorkspaceTransaction(writerPool, id, async tx => {
          if (await contactAddresses.hasNativeContacts(tx, id) || await authority.hasInbound(tx, id)
            || await authority.hasRestoredSuppressions(tx,id) || await authority.hasOppositions(tx,id)) return true;
          let after = '0';
          for (;;) {
            const ids = await contactAddresses.unindexedIds(tx, id, after);
            for (const contact of ids) {
              if (contact.hasAuthority && isNativeContactSource((await display.readInTransaction(tx, id, contact.id)).created_source)) return true;
            }
            if (ids.length < 100) return false;
            after = ids.at(-1).id;
          }
        });
        if (changedContacts) {
          throw Object.assign(new Error('O recebimento no PostgreSQL exige conciliação antes do retorno.'), { code: 'DEMO_INBOUND_RETURN_UNAVAILABLE' });
        }
        if (await stageMoves.hasMoves(id)) {
          throw Object.assign(new Error('As movimentações de contatos exigem conciliação antes do retorno.'), { code: 'DEMO_STAGE_MOVE_RETURN_UNAVAILABLE' });
        }
        const baseline = await catalogs.readOperationalCatalog(id);
        if ((await catalogs.readStageHistory(id, baseline))?.size) {
          throw Object.assign(new Error('As alterações de etapas exigem conciliação antes do retorno.'), { code: 'DEMO_PIPELINE_RETURN_UNAVAILABLE' });
        }
        if (await display.hasLabelRevisions(id)) {
          throw Object.assign(new Error('As alterações de etiquetas exigem conciliação antes do retorno.'), { code: 'DEMO_LABEL_RETURN_UNAVAILABLE' });
        }
        if (await display.hasHandoffRevisions(id)) {
          throw Object.assign(new Error('As intervenções de atendimento exigem conciliação antes do retorno.'), { code:'DEMO_HANDOFF_RETURN_UNAVAILABLE' });
        }
        if (await attribution.hasEntries(id)) {
          throw Object.assign(new Error('Os registros de origem exigem conciliação antes do retorno.'), { code:'DEMO_ATTRIBUTION_RETURN_UNAVAILABLE' });
        }
        if (await repository.hasInboxProfileChanges(id)) {
          throw Object.assign(new Error('As alterações do perfil do contato exigem conciliação antes do retorno.'), { code: 'DEMO_CONTACT_RETURN_UNAVAILABLE' });
        }
        if (await display.hasConsumedDrafts(id)) {
          throw Object.assign(new Error('Os rascunhos consumidos exigem conciliação antes do retorno.'), { code: 'DEMO_DRAFT_RETURN_UNAVAILABLE' });
        }
        if (await authority.hasAssignments(id)) {
          throw Object.assign(new Error('As atribuições de responsáveis exigem conciliação antes do retorno.'), { code: 'DEMO_ASSIGNMENT_RETURN_UNAVAILABLE' });
        }
        const hasEmailLinks = await withWorkspaceTransaction(writerPool, id, async tx =>
          (await tx.query('SELECT 1 FROM crm.email_archived_lead_links WHERE workspace_id=$1 LIMIT 1', [id])).rowCount === 1);
        if (hasEmailLinks) throw Object.assign(new Error('Os vínculos de e-mail exigem conciliação antes do retorno.'),
          { code: 'DEMO_EMAIL_LINK_RETURN_UNAVAILABLE' });
        const configuredChannels = await withWorkspaceTransaction(writerPool, id, tx =>
          whatsappConfiguration.list(tx, id, { includeArchived: true }));
        if (configuredChannels) throw Object.assign(new Error('Os canais de WhatsApp exigem conciliação antes do retorno.'),
          { code: 'WHATSAPP_CONFIGURATION_RETURN_UNAVAILABLE' });
        const hasSessions = await withWorkspaceTransaction(writerPool,id,async tx =>
          (await tx.query('SELECT 1 FROM crm.inbox_native_handling_heads WHERE workspace_id=$1 LIMIT 1',[id])).rowCount===1);
        if (hasSessions) throw Object.assign(new Error('As sessões de atendimento exigem conciliação antes do retorno.'),
          { code:'DEMO_HANDLING_RETURN_UNAVAILABLE' });
      }
      const snapshot = readDemoLegacyIdentity(directory, ownerEmail);
      const changes = await authIdentity.planReturnSnapshot(snapshot);
      return { snapshot, changes };
    },
    applyReturnIdentity: plan => applyDemoLegacyIdentityReturn(directory, ownerEmail, plan),
    async purgeExpiredAuthState(workspaces = []) {
      const result = await authPool.query('SELECT crm.purge_expired_auth_state(), crm.purge_expired_webauthn_challenges()');
      let failure;
      for (const { id } of workspaces) {
        const outcomes = await Promise.allSettled([
          withWorkspaceTransaction(writerPool, id, tx => oauthAuthorization.purgeExpired(tx, id)),
          withWorkspaceTransaction(writerPool, id, tx => oauthExchanges.reconcileExpired(tx, id)),
          withWorkspaceTransaction(writerPool, id, tx => oauthGrants.expire(tx, id))
        ]);
        failure ??= outcomes.find(item => item.status === 'rejected');
      }
      if (failure) throw failure.reason;
      return result;
    },
    resetSessions: () => holder.query('SELECT crm.reset_auth_sessions()'),
    captureRestoredSuppression(workspaceId, contactId) {
      if (vpsValidation) throw new Error('A prova de supressão exige a validação local.');
      return withWorkspaceTransaction(writerPool,workspaceId,tx=>authority.captureRestoredSuppression(tx,workspaceId,contactId), {readOnlySnapshot:true});
    },
    async prepareRestoredAuth({ suppressionProof } = {}) {
      if (suppressionProof !== undefined && (vpsValidation || !suppressionProof || typeof suppressionProof !== 'object')) {
        throw new Error('A prova de supressão exige a validação local.');
      }
      const identity = await authIdentity.openRuntime();
      const invitations = createPostgresInvitations({ writePool: writerPool, keyProvider, identity });
      const workspaces = identity.allWorkspaces();
      if (suppressionProof && !workspaces.some(({id})=>id===suppressionProof.workspaceId)) {
        throw Object.assign(new Error('A empresa da supressão não está na cópia.'),{code:'INBOX_RESTORE_SUPPRESSION_INVALID'});
      }
      const { suppressionApplied, cancelled, revoked, outboundHeld, imap, whatsappCatalogs, whatsappSessions, whatsappReceipts, oauthCancelled, exchangesPaused, grantsPaused, calendarPublicationsPaused, calendarAttemptsPaused, workflowEffectsPaused, workflowAttemptsUncertain } = await withPostgresTransaction(writerPool, async tx => {
        const revoked = await invitations.revokeRestoredPending(tx);
        let suppressionApplied;
        let outboundHeld = 0, whatsappCatalogs = 0, whatsappSessions = 0, whatsappReceipts = 0, oauthCancelled = 0, exchangesPaused = 0, grantsPaused = 0, calendarPublicationsPaused = 0, calendarAttemptsPaused = 0, workflowEffectsPaused = 0, workflowAttemptsUncertain = 0;
        const imap = { verifiedGenerations: 0, partialGenerations: 0, earlierGenerations: 0, verifiedMessages: 0 };
        const imapEncryption = createRecordEncryption(keyProvider);
        for (const { id } of workspaces) {
          await tx.query("SELECT pg_catalog.set_config('crm.workspace_id',$1,true)", [id]);
          await authority.verifyNativeInboundProofs(tx,id);
          await authority.verifyRestoredSuppressions(tx,id);
          await authority.verifyOppositions(tx,id);
          if(id===suppressionProof?.workspaceId) suppressionApplied=await authority.applyRestoredSuppression(tx,id,suppressionProof);
          const imapProof = await verifyEmailImapRestore(tx, imapEncryption, id);
          if (await whatsappConfiguration.list(tx, id, { includeArchived: true })) whatsappCatalogs++;
          whatsappSessions += await whatsappSessionAuth.pauseRestored(tx, id);
          whatsappReceipts += await whatsappInbound.verifyRestored(tx, id);
          oauthCancelled += await oauthAuthorization.cancelRestored(tx, id);
          exchangesPaused += await oauthExchanges.prepareRestore(tx, id);
          grantsPaused += await oauthGrants.pauseRestored(tx, id);
          await calendarEvents.verifyRestoredRevisions(tx,id);
          calendarAttemptsPaused += await calendarDispatch.reconcile(tx,id,true);
          calendarPublicationsPaused += await calendarPublication.pauseRestored(tx, id, calendarEvents.verifyPublicationRevision);
          await workflowDrafts.verifyRestoredRuns(tx,id);
          const workflowCopy=await workflowHttpOutbox.reconcile(tx,id,{restored:true});
          workflowEffectsPaused += workflowCopy.paused;
          workflowAttemptsUncertain += workflowCopy.uncertain;
          for (const key of Object.keys(imap)) imap[key] += imapProof[key];
          await campaignDispatch.pauseRestored(tx, id);
          outboundHeld += await outboundEmail.prepareRestore(tx,id,imapHistory.readMailbox,imapHistory.replyReference);
          await conversionDispatch.prepareRestore(tx, id);
          await tx.query(`INSERT INTO crm.manual_send_restore_holds (workspace_id,intent_id)
            SELECT workspace_id,id FROM crm.send_intents
            WHERE workspace_id=$1 AND kind='manual-message' AND state IN ('pending','reserved')
            ON CONFLICT (workspace_id,intent_id) DO NOTHING`, [id]);
          const laterResume = await tx.query(`SELECT 1 FROM crm.workflow_wait_restore_holds AS held
            JOIN crm.workflow_wait_restore_resumes AS resumed USING (workspace_id,command_id)
            WHERE held.workspace_id=$1 AND resumed.generation>held.generation LIMIT 1`, [id]);
          if (laterResume.rowCount) throw Object.assign(new Error('Os comprovantes da espera não correspondem à geração restaurada.'),
            { code:'WORKFLOW_WAIT_RESTORE_GENERATION_MISMATCH' });
          await tx.query(`INSERT INTO crm.workflow_wait_restore_holds AS held (workspace_id,command_id)
            SELECT workspace_id,command_id FROM crm.operation_workflow_local_waits
            WHERE workspace_id=$1 AND state='pending'
            ON CONFLICT (workspace_id,command_id) DO UPDATE SET generation=held.generation+1,
              recorded_at=GREATEST(held.recorded_at,pg_catalog.clock_timestamp())
            WHERE EXISTS (SELECT 1 FROM crm.workflow_wait_restore_resumes AS resumed
              WHERE resumed.workspace_id=held.workspace_id AND resumed.command_id=held.command_id AND resumed.generation=held.generation)`, [id]);
        }
        const { rows: [{ cancelled }] } = await tx.query('SELECT crm.reset_restored_auth_state() AS cancelled');
        return { suppressionApplied, cancelled, revoked, outboundHeld, imap, whatsappCatalogs, whatsappSessions, whatsappReceipts, oauthCancelled, exchangesPaused, grantsPaused, calendarPublicationsPaused, calendarAttemptsPaused, workflowEffectsPaused, workflowAttemptsUncertain };
      });
      for (const id of revoked) createPrivateBootstrapDelivery(directory, { folder: 'synthetic-invitations', name: id + '.txt' }).clear();
      return { emailRequestsCancelled: Number(cancelled), invitationsRevoked: revoked.length, outboundHeld, authenticationPrepared: true,
        ...(suppressionApplied!==undefined && {suppressionApplied}),
        ...(imap.verifiedGenerations || imap.partialGenerations || imap.earlierGenerations ? { imap } : {}),
        ...(whatsappCatalogs ? { whatsappCatalogs } : {}), ...(whatsappSessions ? { whatsappSessions } : {}),
        ...(whatsappReceipts ? { whatsappReceipts } : {}), ...(oauthCancelled ? { oauthCancelled } : {}), ...(exchangesPaused ? { exchangesPaused } : {}),
        ...(grantsPaused ? { grantsPaused } : {}), ...(calendarPublicationsPaused ? { calendarPublicationsPaused } : {}), ...(calendarAttemptsPaused ? { calendarAttemptsPaused } : {}), ...(workflowEffectsPaused?{workflowEffectsPaused}:{}),
        ...(workflowAttemptsUncertain?{workflowAttemptsUncertain}:{}) };
    },
    async indexInboxMedia(workspaceId, workspaceDirectory) {
      const filename = join(workspaceDirectory, 'inbox.sqlite');
      const ids = existsSync(filename) ? readLegacyMediaReservationIds(filename) : undefined;
      await mediaRefs.importLegacyReservations(workspaceId, ids);
      return mediaRefs.indexExisting(workspaceId);
    },
    async importInboxScheduleHistory(workspaceId, workspaceDirectory) {
      const filename = join(workspaceDirectory, 'inbox.sqlite');
      const source = existsSync(filename) ? new DatabaseSync(filename, { readOnly: true }) : null;
      try {
        source?.exec('BEGIN');
        await scheduleHistory.importSnapshot(workspaceId, source && legacyDemoScheduleHistory(source), async (tx, contactId, address) => {
          const contact = await repository.readContactInTransaction(tx, workspaceId, contactId, { lock: true });
          return contact?.channel === 'demo' && contact.address === address;
        });
      } finally { source?.close(); }
    },
    verifyCampaignArchive: campaignArchive.verify,
    async campaignArchiveWorkspaces() {
      return (await authIdentity.openRuntime()).allWorkspaces();
    },
    importCampaignArchive(workspaceId, acceptedInbox, allowMissing) {
      return inspectAcceptedLegacyInbox(directory, workspaceId, acceptedInbox, async source => {
        const snapshot = readLegacyCampaignSnapshot(source);
        if (!snapshot) {
          if ((await campaignArchive.verify(workspaceId)).manifest !== null) {
            throw Object.assign(new Error('A origem do arquivo de campanhas não está disponível.'), { code: 'CAMPAIGN_ARCHIVE_SOURCE_MISSING' });
          }
          return { campaigns: 0, steps: 0, replayed: false, records: 0, manifest: null };
        }
        return campaignArchive.importSnapshot(workspaceId, snapshot, async (tx, contactId, address, channel) => {
          const contact = await repository.readContactInTransaction(tx, workspaceId, contactId, { lock: true });
          return contact?.channel === channel && contact.address === address;
        });
      }, { allowMissing });
    },
    async importLeadAuthority(workspaceId, workspaceDirectory) {
      const filename = join(workspaceDirectory, 'inbox.sqlite');
      if (!existsSync(filename)) return { imported: 0, replayed: 0 };
      const source = new DatabaseSync(filename, { readOnly: true });
      try {
        source.exec('BEGIN');
        let imported = 0, replayed = 0;
        for (const sourceContact of readLegacyInboxAuthority(source)) {
          const fresh = await authority.importFrozen(workspaceId, sourceContact.id, sourceContact.authority, async tx => {
            const contact = await repository.readContactInTransaction(tx, workspaceId, sourceContact.id, { lock: true });
            if (contact?.channel !== sourceContact.channel || contact.address !== sourceContact.address) return false;
            await display.importInTransaction(tx, workspaceId, sourceContact.id, sourceContact.presentation);
            return true;
          });
          if (fresh) imported += 1;
          else replayed += 1;
        }
        return { imported, replayed };
      } finally { source.close(); }
    },
    async prepareWorkspace(workspaceId) {
      await mediaRefs.assertIndexed(workspaceId);
      const mediaArchive = attachments && await mediaRefs.assertLegacyReservations(workspaceId);
      await display.assertImported(workspaceId);
      const scheduleArchive = await scheduleHistory.assertImported(workspaceId);
      if (mediaArchive && scheduleArchive) verifiedInboxArchives.add(workspaceId);
      await withWorkspaceTransaction(writerPool, workspaceId, tx => contactAddresses.assertActiveLookupKey(tx, workspaceId));
      let after = '0';
      for (;;) {
        const page = await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
          const rows = await contactAddresses.unindexedIds(tx, workspaceId, after);
          for (const { id, hasAuthority } of rows) {
            const contact = await repository.readContactInTransaction(tx, workspaceId, id, { lock: true });
            const metadata = hasAuthority && await display.readInTransaction(tx, workspaceId, id);
            if (!contact || isNativeContactSource(metadata?.created_source)
              || (hasAuthority && !supportsContactAddress(contact))) {
              throw Object.assign(new Error('O contato não possui evidência de origem para o índice.'), { code: 'DEMO_CONTACT_INDEX_INVALID' });
            }
            if (supportsContactAddress(contact)) await contactAddresses.insert(tx, workspaceId, id, contact.channel, contact.address);
          }
          return rows;
        });
        if (page.length < 100) break;
        after = page.at(-1).id;
      }
      await withWorkspaceTransaction(writerPool, workspaceId, tx => authority.assertAddressCoverage(tx, workspaceId));
      let canonicalAfter = '0';
      while(canonicalAfter!==null) {
        canonicalAfter=await withWorkspaceTransaction(writerPool,workspaceId,
          tx=>canonicalEmails.indexPage(tx,workspaceId,canonicalAfter));
      }
      const baseline = await catalogs.readOperationalCatalog(workspaceId);
      operationalCatalogs.set(workspaceId, baseline);
      stageHistories.set(workspaceId, await catalogs.readStageHistory(workspaceId, baseline));
    },
    restoreHistory(workspaces) {
      const intents = createSendIntentRepository({ pool: writerPool, keyProvider });
      return restoreDemoHistory({ pool: writerPool, messages: repository, intents, attachments, mediaStore }, workspaces);
    },
    close: closeRuntime,
    ...(oauthValidation && { stageSyntheticOAuth: oauthAuthorization.stage }),
    enforce(path, method, publicPage) {
      if (oauthValidation && (method === 'GET' && path === '/oauth/callback/google'
        || method === 'GET' && (path === '/api/integration-oauth' || syntheticOAuthCalendarsPath.test(path))
        || method === 'POST' && ['/api/integration-oauth/authorize','/api/integration-oauth/finalize'].includes(path))) return;
      if (method === 'GET' && (path === '/api/campaigns' || /^\/api\/campaigns\/[a-f0-9-]{36}$/.test(path))
        || method === 'POST' && (path === '/api/campaigns' || /^\/api\/campaigns\/[a-f0-9-]{36}\/activate$/.test(path))
        || method === 'DELETE' && /^\/api\/campaigns\/[a-f0-9-]{36}$/.test(path)) return;
      if (recoveryRelay && method === 'POST' && path === '/api/auth/recovery/request') return;
      if (captureInvitations) {
        if (method === 'GET' && (/^\/invite\/(default|[a-f0-9-]{36})$/.test(path) || path === '/api/team/invitations')) return;
        if (method === 'POST' && (['/api/invitations/inspect', '/api/invitations/accept', '/api/team/invitations'].includes(path)
          || /^\/api\/team\/invitations\/[a-f0-9-]{36}\/resend$/.test(path))) return;
        if (method === 'DELETE' && /^\/api\/team\/invitations\/[a-f0-9-]{36}$/.test(path)) return;
      }
      if (mfaOrigin && method === 'GET' && path === '/api/auth/mfa/credentials') return;
      if (mfaOrigin && method === 'POST' && ['/api/auth/setup', '/api/auth/mfa/finish', '/api/auth/mfa/register', '/api/auth/mfa/revoke'].includes(path)) return;
      if (method === 'PATCH' && /^\/api\/team\/[^/]+$/.test(path)) return;
      if (method === 'PATCH' && /^\/api\/leads\/\d+$/.test(path)) return;
      if (method === 'GET' && (reads.has(path) || path === '/api/board' || /^\/api\/leads\/\d+$/.test(path))) return;
      if (method === 'GET' && /^\/api\/leads\/\d+\/metrics$/.test(path)) return;
      if (method === 'GET' && /^\/api\/pipelines(?:\/[^/]+)?$/.test(path)) return;
      if (method === 'GET' && path === '/api/pipeline-routing' || method === 'POST' && path === '/api/pipeline-routing/preview') return;
      if (['GET', 'PUT'].includes(method) && path === '/api/pipeline-routing/draft'
        || method === 'POST' && path === '/api/pipeline-routing/draft/preview') return;
      if (['GET', 'PUT'].includes(method) && path === '/api/pipeline-routing/activation') return;
      if (method === 'GET' && /^\/api\/email\/(?:accounts|messages)(?:\/[a-f0-9-]{36})?$/.test(path)) return;
      if (dispatchOutbound && method === 'POST' && path === '/api/email/messages/send') return;
      if (imapValidation && method === 'POST' && path === `/api/email/accounts/${validationImapAccountId}/sync`) return;
      if (method === 'GET' && /^\/api\/email\/attachments\/[a-f0-9-]{36}$/.test(path)) return;
      if (method === 'GET' && /^\/api\/channels\/(?:primary|[a-f0-9-]{36})$/.test(path)) return;
      if (method === 'POST' && path === '/api/channels') return;
      if (['PATCH', 'DELETE'].includes(method) && /^\/api\/channels\/[a-f0-9-]{36}$/.test(path)) return;
      if (['PATCH','PUT'].includes(method) && /^\/api\/email\/messages\/[a-f0-9-]{36}\/link$/.test(path)) return;
      if (method==='POST' && /^\/api\/email\/messages\/[a-f0-9-]{36}\/create-lead$/.test(path)) return;
      if (method === 'GET' && /^\/api\/tasks(?:\/[a-f0-9-]{36})?$/.test(path)) return;
      if (method === 'GET' && path === '/api/task-alerts') return;
      if (method === 'GET' && (/^\/api\/calendars(?:\/[a-f0-9-]{36}(?:\/availability)?)?$/.test(path)
        || /^\/api\/calendars\/[^/]{1,6144}\/export$/.test(path)
        || /^\/api\/calendar-events(?:\/[^/]{1,6144}(?:\/export)?)?$/.test(path))) return;
      if (method === 'POST' && /^\/api\/calendars\/[a-f0-9-]{36}\/import$/.test(path)) return;
      if (method === 'POST' && path === '/api/calendars') return;
      if (['PUT','PATCH','DELETE'].includes(method) && /^\/api\/calendars\/[a-f0-9-]{36}$/.test(path)) return;
      if (method === 'POST' && path === '/api/calendar-events') return;
      if (['PUT','PATCH','DELETE'].includes(method) && /^\/api\/calendar-events\/[a-f0-9-]{36}$/.test(path)) return;
      if (method === 'GET' && /^\/api\/transcripts(?:\/[^/]{1,12288})?$/.test(path)) return;
      if (method === 'GET' && /^\/api\/quick-replies(?:\/[1-9]\d{0,18}\/attachment)?$/.test(path)) return;
      if (method === 'POST' && path === '/api/quick-replies') return;
      if (method === 'DELETE' && /^\/api\/quick-replies\/[1-9]\d{0,18}$/.test(path)) return;
      if (method === 'GET' && (path==='/api/company-profile'||/^\/api\/company-files(?:\/[^/]{1,12288}\/download)?$/.test(path))) return;
      if (method === 'PUT' && path === '/api/company-profile') return;
      if (method === 'POST' && path === '/api/company-files') return;
      if (method === 'DELETE' && /^\/api\/company-files\/[^/]{1,12288}$/.test(path)) return;
      const workflowRoute = /^\/api\/workflows(?:\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(logs|test|run))?)?$/.exec(path);
      if (workflowRoute) {
        const [, id, action] = workflowRoute;
        if (method === 'GET' && (!action || ['logs','run'].includes(action))) return;
        if (method === 'POST' && (!id || ['test', 'run'].includes(action))) return;
        if (method === 'PATCH' && id && action === 'run') return;
        if (['PUT','DELETE'].includes(method) && id && !action) return;
      }
      if (['POST', 'PATCH'].includes(method) && /^\/api\/task-alerts\/[a-f0-9-]{36}$/.test(path)) return;
      if (method === 'POST' && path === '/api/tasks') return;
      if (['PUT', 'PATCH'].includes(method) && /^\/api\/tasks\/[a-f0-9-]{36}$/.test(path)) return;
      if (method === 'PUT' && (path === '/api/pipeline' || /^\/api\/pipelines\/[^/]+\/stages$/.test(path))) return;
      if (attachments && method === 'GET' && /^\/api\/(?:audio|media)\/\d+$/.test(path)) return;
      if (method === 'GET' && publicPage) return;
      if (method === 'POST' && (writes.has(path) || /^\/api\/leads\/\d+$/.test(path))) return;
      if (method === 'POST' && (path === '/api/demo/inbound' || path === '/api/contact-tools')) return;
      if (method === 'POST' && /^\/api\/leads\/\d+\/scheduled$/.test(path)) return;
      if (method === 'DELETE' && /^\/api\/leads\/\d+\/scheduled\/(?:[1-9]\d{0,15}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(path)) return;
      throw unavailable();
    },
    attach({ workspaceId, auth }) {
      let leadAccessVersion = 0, calendarAccessVersion = 0, companyMaterialsVersion = 0, savedReplyVersion = 0;
      let pendingLeadAssignments = 0;
      let archiveMailVersion = 0, pendingArchiveLinks = 0;
      let imapSyncBusy = false;
      let outboundReconciledAt = 0;
      let conversionReconciledAt = 0;
      let archiveMailEpoch = randomUUID();
      function withCampaignAccess(assertMember, operation, includeDisplay = false) {
        return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
          const member = await assertMember(tx);
          const cache = new Map();
          const readContact = async (connection, id) => {
            if (!cache.has(id)) cache.set(id, await loadLeadInTransaction(connection, id, {
              includeName: includeDisplay, canRead: lead => canAccessLead(member, lead)
            }));
            return cache.get(id);
          };
          return operation(tx, member, readContact);
        });
      }
      async function initialLink(tx, id, catalog) {
        return (await pipelineLinks.readContactInTransaction(tx, workspaceId, id, operationalCatalogs.get(workspaceId)))
          ?? contactAddresses.link(tx, workspaceId, id, catalog);
      }
      async function nativeTiming(tx, id, before, budget) {
        const history = await repository.timingHistoryInTransaction(tx, workspaceId, id, before, budget);
        return history.flatMap(({ direction, createdAt, account, channelId, receivedKind, senderKind, senderUserId, localWorkflowCommandId, campaignIntentId }) => {
          const knownIncoming = direction === 'in' && receivedKind === nativeDemoContactSource;
          const knownSender = senderKind === 'human' || (senderKind === 'automation' && (localWorkflowCommandId || campaignIntentId));
          const knownOutgoing = direction === 'out' && knownSender && typeof senderUserId === 'string' && senderUserId;
          if (account !== 'demo' || channelId !== 'demo' || (!knownIncoming && !knownOutgoing)) {
            throw new RequestError(409, 'O histórico deste contato precisa ser conciliado para calcular o indicador.');
          }
          if (senderKind === 'automation') return [];
          return [{ direction, created_at:createdAt, received_kind:'live', channel_id:channelId,
            sender_kind:senderKind, sender_user_id:senderUserId }];
        });
      }
      async function loadLeadInTransaction(tx, id, { lock = false, commercial = false, canRead, includeDisplay = true,
        includeName = false, includeTracking = false, includeDeliveryAddress = false, forExport = false, forMetrics = false, maximumBytes } = {}) {
        const numericId = Number(id);
        if (numericId < 1 || (!Number.isSafeInteger(numericId) && !forExport)) return null;
        const publicId = Number.isSafeInteger(numericId) ? numericId : String(id);
        const access = await authority.getInTransaction(tx, workspaceId, id);
        if (!access) return null;
        const authorityScope = { id: publicId, assigned_user_id: access.assignedUserId, optedOut: access.suppressed };
        if (canRead && !await canRead(authorityScope)) return null;
        const contact = await repository.readContactInTransaction(tx, workspaceId, id, { lock, maximumBytes });
        if (!['demo', 'email', 'whatsapp'].includes(contact?.channel)) return null;
        const scoped = { ...authorityScope, channel: contact.channel, ...(includeDeliveryAddress && { address: contact.address }) };
        if (forExport) return { id: publicId, channel: contact.channel, name: contact.name, address: contact.address, email: contact.email };
        if (!commercial) return includeName ? { ...scoped, name: contact.name } : scoped;
        const catalog = currentCatalog();
        const link = await stageMoves.read(tx, workspaceId, await initialLink(tx, id, catalog), catalog);
        const presentation = includeDisplay && await display.readInTransaction(tx, workspaceId, id);
        const trackingHistoryReady = isNativeContactSource(presentation?.created_source);
        const traffic = includeTracking && trackingHistoryReady && await attribution.read(tx,workspaceId,id);
        return { ...presentation, ...(contact.channel === 'email' && { draft: null }), ...scoped,
          ...(traffic && { attribution:traffic }),
          ...(includeDisplay && { trackingHistoryReady }),
          name: contact.name, address: contact.address, email: contact.email,
          assigned_user_name: access.assignedUserName,
          pipeline_id: link?.pipelineId ?? null, stage: link?.stageId ?? null, outcome: link?.outcome ?? null,
          canMoveWithinPipeline: Boolean(link), handoffResumesRules:false,
          ...(forMetrics && {hasPipelineTransfers:link?.hasPipelineTransfers === true}),
          pipeline_pinned: link?.pinned ?? false, pipeline_routing_state: link?.routingState ?? null,
          routed_rule_id: link?.routedRuleId ?? null, lost_reason: link?.lostReason ?? null, value: link?.value ?? null,
          pipeline_source: link?.pipelineSource ?? null, pipeline_channel_id: link?.pipelineChannelId ?? null,
          pipeline_email_account_id: link?.pipelineEmailAccountId ?? null };
      }
      async function loadLead(id, { commercial = true, canRead, includeTracking = false } = {}) {
        if (!Number.isSafeInteger(id) || id < 1) return null;
        return withWorkspaceTransaction(writerPool, workspaceId, tx => loadLeadInTransaction(tx, id, { commercial, canRead, includeTracking }));
      }
      const baseline = operationalCatalogs.get(workspaceId);
      const currentCatalog = () => operationalPipelineCatalog(baseline, stageHistories.get(workspaceId));
      const projectInboundWhatsApp = createWhatsAppInboxProjector({ workspaceId, contactAddresses, repository, authority });
      async function changeCommercialPosition(tx,id,lead,{stage,outcome,pipeline},actor,workflowCommandId) {
        const history=await catalogs.readStageHistoryInTransaction(tx,workspaceId,baseline);
        const catalog=operationalPipelineCatalog(baseline,history);
        const frozen=await initialLink(tx,id,catalog);
        const changedAt=Date.now();
        const recordFirstSale=isNativeContactSource(lead.created_source) ? firstSales.record : undefined;
        let moved;
        if(pipeline!==undefined)moved=await stageMoves.transfer(tx,workspaceId,frozen,pipeline,actor.id,catalog,history,changedAt,recordFirstSale);
        else if(outcome!==undefined)moved=await stageMoves.setOutcome(tx,workspaceId,frozen,outcome,actor.id,catalog,history,changedAt,recordFirstSale);
        else moved=await stageMoves.move(tx,workspaceId,frozen,stage,actor.id,catalog,history,changedAt,workflowCommandId,recordFirstSale);
        if(lead.created_source===nativeDemoContactSource && (!workflowCommandId || moved.stageRevision!==null)) {
          const at=new Date(changedAt).toISOString();
          if(moved.outcome!=='open')await handling.stop(tx,workspaceId,id,at);
          else if(moved.pipelineId!==lead.pipeline_id)await handling.transfer(tx,workspaceId,id,moved.pipelineId,at);
        }
        return moved;
      }
      async function createInboxContact(tx, actor, input, source, receivedAt, { emailAccountId, emailOriginBatchId, emailImapOriginId, route = true, traffic } = {}) {
        const history = await catalogs.readStageHistoryInTransaction(tx, workspaceId, baseline);
        const catalog = operationalPipelineCatalog(baseline, history);
        const activation = route ? await pipelineActivation.readCurrentInTransaction(tx, workspaceId) : null;
        let selection;
        if (activation?.draftRevision) {
          const draft = await pipelineRouting.readRevisionInTransaction(tx, workspaceId, baseline?.batchId, activation.draftRevision);
          const destinations = routingDestinations(catalog);
          const rules = checkedRoutingRules(draft.rules, destinations);
          selection = previewRouting(rules, { channel: input.channel, source: source.slice('postgres:'.length), traffic,
            ...(input.channel === 'demo' && { channelId: 'demo' }) }, destinations);
        }
        const ordinal = (catalog?.pipelines.findIndex(item => item.active
          && (selection ? item.id === selection.pipelineId : item.isDefault)) ?? -1) + 1;
        const pipelineId = catalog?.pipelines[ordinal - 1]?.id;
        const stages = stageDetails(catalog, pipelineId);
        const stage = selection ? stages.find(item => item.id === selection.stageId) : stages[0];
        if (!pipelineId || !stage) throw new RequestError(409, 'Provisione o funil padrão da empresa para receber contatos.');
        if (!verifiedInboxArchives.has(workspaceId)) {
          const nativeWorkspace = Boolean(auth.getWorkspace(workspaceId)?.catalogBatchId);
          await mediaRefs.prepareForNewContact(tx, workspaceId, nativeWorkspace);
          await scheduleHistory.prepareForNewContact(tx, workspaceId, nativeWorkspace);
        }
        const { rows: [next] } = await tx.query(`SELECT (COALESCE(max(id), 0)::numeric+1)::text AS id
          FROM crm.contacts WHERE workspace_id=$1 AND id>0`, [workspaceId]);
        if (!Number.isSafeInteger(Number(next.id))) throw new RequestError(409, 'A empresa atingiu o limite de identificadores de contatos.');
        const contactId = next.id;
        await repository.createContactInTransaction(tx, workspaceId, { ...input, id: contactId });
        await canonicalEmails.stamp(tx,workspaceId,{...input,id:contactId,profileRevision:'0'});
        await authority.registerInTransaction(tx, workspaceId, contactId, {
          assignedUserId: actor.id, assignedUserName: actor.name || actor.email, suppressed: false
        });
        await display.importInTransaction(tx, workspaceId, contactId, {
          created_at: receivedAt.toISOString(), created_source: source, handoff: false, draft: null, labels: []
        });
        const initialAttributionCommandId = traffic ? randomUUID() : null;
        if (initialAttributionCommandId) await attribution.append(tx, workspaceId, contactId, actor.id, initialAttributionCommandId, traffic);
        await contactAddresses.insert(tx, workspaceId, contactId, input.channel, input.address, {
          ordinal, catalogRevision: history?.get(pipelineId)?.revision ?? null, pipelineId, stageId: stage.id, actorId: actor.id,
          createdAt: receivedAt.getTime(), source, emailAccountId, emailOriginBatchId, emailImapOriginId, initialAttributionCommandId,
          ...(selection && { activation, routedRuleId: selection.ruleId })
        });
        return contactId;
      }
      const stageDetails = (catalog, id) => (catalog?.stages ?? []).filter(row => row.pipelineId === id).sort((a, b) => a.position - b.position)
        .map(({ id, name, position, outcome }) => ({ id, name, position, outcome }));
      const stagePairs = rows => rows.map(({ id, name }) => [id, name]);
      function routingDestinations(catalog) {
        return (catalog?.pipelines ?? []).map(({ id, name, active, isDefault }) => ({
          id, name, active, isDefault, stages: stagePairs(stageDetails(catalog, id))
        }));
      }
      function previewRouting(rules, input, destinations) {
        const defaultId = destinations.find(pipeline => pipeline.active && pipeline.isDefault)?.id;
        if (!defaultId) throw new RequestError(409, 'A distribuição precisa de um funil padrão ativo.');
        return choosePipeline(rules, input, destinations, defaultId);
      }
      async function draftRoutingCatalog(tx) {
        const frozen = await catalogs.readOperationalCatalog(workspaceId, { tx });
        const revisions = frozen && await catalogs.readStageHistoryInTransaction(tx, workspaceId, frozen);
        return { frozen, destinations: routingDestinations(operationalPipelineCatalog(frozen, revisions)) };
      }
      const crm = {
        canonicalId: record => record.id,
        pipeline(pipelineId) {
          const catalog = currentCatalog();
          if (!catalog) return [];
          const selected = pipelineId ?? catalog.pipelines.find(row => row.isDefault).id;
          return stagePairs(stageDetails(catalog, selected));
        },
        getLeadChannels: () => [],
        async schedules(leadId) {
          const current = await durable.schedules(leadId);
          const transferred = new Set(current.map(job => job.id));
          const frozen = await scheduleHistory.read(workspaceId, leadId);
          return current.concat(frozen.filter(job => !transferred.has(job.id))).slice(0, 100);
        },
        async attachment(mediaId, { canReadLead }) {
          if (!Number.isSafeInteger(mediaId) || mediaId < 1) return null;
          for await (const { id: attachmentId, messageId, leadId: contactId } of mediaRefs.references(workspaceId, mediaId)) {
            const leadId = Number(contactId);
            const access = await loadLead(leadId, { commercial: false });
            if (!await canReadLead(leadId, access)) continue;
            const pair = await repository.getContactWithMessage(workspaceId, { contactId: leadId, messageId });
            if (!['demo', 'whatsapp'].includes(pair?.contact.channel)) continue;
            const metadata = pair.message.metadata;
            if (metadata?.legacyAttachmentId !== String(mediaId) || metadata.attachmentId !== attachmentId) return null;
            if (targetAttachmentId(workspaceId, messageId, String(mediaId)) !== attachmentId) return null;
            if (!isLegacyAttachmentMetadata({ kind: metadata.attachmentKind, name: metadata.attachmentName, mime: metadata.attachmentMime })) return null;
            if (!await canReadLead(leadId, access)) return null;
            const object = await attachments.get(workspaceId, { id: attachmentId, messageId }, { canOpen: () => canReadLead(leadId, access) });
            if (!object) continue;
            let allowed = false;
            try {
              allowed = object.name === metadata.attachmentName && object.mime === metadata.attachmentMime && await canReadLead(leadId, access);
              return allowed ? { name: object.name, kind: metadata.attachmentKind, mime: object.mime, bytes: object.bytes,
                authorizedLeadId: leadId } : null;
            } finally { if (!allowed) object.bytes.fill(0); }
          }
          return null;
        },
        async page(leadId, before) {
          const page = await repository.page(workspaceId, leadId, before || undefined);
          return { ...page, messages: page.messages.map(({ id, contactId, direction, createdAt, body, externalId, metadata }) => ({
            id: Number(id), lead_id: Number(contactId), direction, created_at: createdAt, body, external_id: externalId,
            account: metadata?.account, channel_id: metadata?.channelId, sender_user_id: metadata?.senderUserId,
            sender_kind: metadata?.senderKind,
            ...(attachments && metadata?.legacyAttachmentId && {
              audio_id: Number(metadata.legacyAttachmentId),
              attachment: { kind: metadata.attachmentKind, name: metadata.attachmentName, mime: metadata.attachmentMime }
            })
          })) };
        }
      };
      const whatsappDelivery = whatsappValidationAdapter && createWhatsAppManualDelivery({
        workspaceId, configuration: whatsappConfiguration, adapterFor: whatsappValidationAdapter
      });
      const authorizationPorts = {
        findActor: async ({ tx, actorId }) => {
          const actor = await auth.workspaceUser(workspaceId, actorId, tx);
          return actor && { ...actor, active: true };
        },
        findLead: ({ tx, leadId, actor }) => loadLeadInTransaction(tx, leadId, { lock: true,
          includeDeliveryAddress: Boolean(whatsappDelivery), canRead: row => canAccessLead(actor, row) }),
        findDestination: scope => scope.lead.channel === 'demo' ? { channelId: 'demo', accountId: 'demo', ready: true } :
          whatsappDelivery?.findDestination(scope),
        isSuppressed: ({ lead }) => lead.optedOut
      };
      const authorize = createManualSendAuthorization(authorizationPorts);
      const authorizeCampaign = createManualSendAuthorization({ ...authorizationPorts, capability: 'campaigns.manage' });
      const durable = createDurableManualSend({
        workspaceId, pool: writerPool, keyProvider, authorize, mediaStore, onReconciled: publishUpdate,
        recordCampaignStart: campaignDispatch.recordStart,
        async authorizeCampaign(input) {
          return await authorizeCampaign(input) ?? await campaignDispatch.authorize(input);
        },
        async send(command) {
          if (command.whatsappRecipient) return whatsappDelivery.send(command);
          const { jobId, leadId, accountId, channelId, media } = command;
          if (media) await mediaStore.use(workspaceId, jobId, media, () => {});
          return { accepted: true, leadId, accountId, channelId, providerReference: demoProviderReference(randomUUID()) };
        },
        recordConfirmation({ tx, jobId, message }) {
          const { media } = message;
          const save = async bytes => {
            let attachment;
            const confirmedAt = new Date().toISOString();
            const saved = await repository.appendMessageInTransaction(tx, workspaceId, message.leadId, messageId => {
              const metadata = { account: message.accountId, channelId: message.channelId, senderUserId: message.actorId,
                senderKind: message.campaignId ? 'automation' : 'human', ...(message.campaignId && { campaignIntentId: jobId }) };
              if (media) {
                const mediaId = demoMediaId(messageId);
                const id = targetAttachmentId(workspaceId, messageId, mediaId);
                attachment = { id, messageId, mediaId, name: media.name, mime: media.mime, bytes };
                Object.assign(metadata, { legacyAttachmentId: mediaId, attachmentId: id, attachmentKind: media.kind,
                  attachmentName: media.name, attachmentMime: media.mime });
              }
              return { direction: 'out', body: message.body, externalId: message.providerReference, createdAt:confirmedAt, metadata };
            }, message.campaignId ? { campaignIntentId: jobId } : undefined);
            if (!saved) throw new Error('O histórico confirmado não foi gravado.');
            if (message.campaignId) await campaignDispatch.linkMessage(tx, workspaceId, message.campaignId, jobId, saved.messageId);
            if (message.usedDraft === true) await display.consumeDraft(tx, workspaceId, { ...saved, jobId, body: message.body });
            const origin = await display.readReportOrigin(tx, workspaceId, message.leadId);
            if (!message.campaignId && origin.created_source === nativeDemoContactSource) {
              const member = await auth.workspaceUser(workspaceId, message.actorId, tx);
              const lead = member && await loadLeadInTransaction(tx,message.leadId,{ commercial:true,includeDisplay:false,
                canRead: row => canAccessLead(member,row) });
              if (lead?.channel === 'demo' && lead.outcome === 'open' && lead.pipeline_id && !lead.optedOut) {
                await handling.start(tx,workspaceId,message.leadId,{ userId:member.id,userName:member.name||member.email,
                  pipelineId:lead.pipeline_id },confirmedAt);
              }
            }
            if (attachment) {
              if (await mediaRefs.legacyIdReserved(tx, workspaceId, attachment.mediaId)
                || await mediaRefs.hasInTransaction(tx, workspaceId, attachment.mediaId)) {
                throw new Error('Identificador de anexo ocupado.');
              }
              await attachments.createInTransaction(tx, workspaceId, attachment);
              await mediaRefs.bindInTransaction(tx, workspaceId, attachment);
            }
            return saved;
          };
          return media ? mediaStore.use(workspaceId, jobId, media, save) : save();
        }
      });
      const subscribers = new Set();
      let tickingTaskAlerts = false, taskAlertCursor = null, taskAlertFailureReportedAt = 0;
      function canReadArchivedLead(tx, member) {
        return async id => {
          const access = await authority.getInTransaction(tx, workspaceId, id);
          return Boolean(access && canAccessLead(member, { assigned_user_id: access.assignedUserId }));
        };
      }
      async function imapMailbox(tx) {
        const saved = await imapHistory.readMailbox(tx, workspaceId, validationImapAccountId);
        const configured = imapValidation?.workspaceId === workspaceId ? imapValidation.mailbox : null;
        const mailbox = saved ?? configured;
        if (!mailbox || await emailDirectory.hasMailboxId(tx, workspaceId, validationImapAccountId)) return null;
        const active = isDeepStrictEqual(mailbox, configured);
        return { ...mailbox, active, verified: active, syncEnabled: active, busy: active && imapSyncBusy,
          ...(saved && active && provisionedOutbound?.workspaceId===workspaceId && {syntheticOutbound:true}) };
      }
      async function requireImapSync(tx, requireViewer) {
        const member = await requireViewer(tx);
        const mailbox = await imapMailbox(tx);
        if (!mailbox?.active || !canReadMailbox(member, mailbox)
          || (member.id !== mailbox.ownerUserId && !await auth.workspaceUser(workspaceId, mailbox.ownerUserId, tx))) {
          throw new RequestError(404, 'A caixa não está disponível para este acesso.');
        }
        return member;
      }
      async function authorizeOutbound(tx, member, { accountId,leadId,to,inReplyTo }) {
        if (!hasPermission(member,'email.send') || !to || syntheticOutboundAddress(to)!==to) return null;
        let mailbox,mailboxRevision;
        if (accountId===syntheticEmailMailbox.id && outboundRelay &&
          !await emailDirectory.hasMailboxId(tx,workspaceId,accountId)) {
          mailbox=syntheticEmailMailbox;
        } else if (accountId===provisionedOutbound?.accountId && workspaceId===provisionedOutbound.workspaceId) {
          mailbox=await imapMailbox(tx);
          if(!mailbox?.syntheticOutbound || !canReadMailbox(member,mailbox) ||
            (mailbox.ownerUserId!==member.id && !await auth.workspaceUser(workspaceId,mailbox.ownerUserId,tx))) return null;
          mailboxRevision=provisionedOutbound.revision;
        } else return null;
        const lead=await loadLeadInTransaction(tx,leadId,{lock:true,commercial:true,includeDisplay:false,
          canRead:scope=>canAccessLead(member,scope)});
        if(leadEmail(lead)!==to)return null;
        let replyMessageId;
        if(inReplyTo){
          if(!mailboxRevision || !hasPermission(member,'email.view'))return null;
          replyMessageId=await imapHistory.replyReference(tx,workspaceId,accountId,{id:inReplyTo,leadId,to});
          if(!replyMessageId)return null;
        }
        return {lead,fromAddress:mailbox.email,mailboxRevision,replyMessageId};
      }
      async function authorizeCalendarPublication(tx, _workspaceId, proof) {
        const member = await auth.workspaceUser(workspaceId,proof.actorId,tx);
        if (member?.id!==proof.actorId || !hasPermission(member,'calendar.manage')) return null;
        const event=await calendarEvents.readPublicationForDispatch(tx,workspaceId,proof,calendarEventRights(tx,member));
        if (!event) return null;
        const destination=await calendarValidationDestination({ tx,workspaceId,eventId:proof.eventId,calendarId:proof.calendarId,
          actorId:proof.actorId,status:proof.eventStatus });
        return { event,destination };
      }
      async function readCalendarPublicationState(tx,id) {
        const receipt=await calendarPublication.readStatus(tx,workspaceId,id);
        if(receipt.attemptId)return calendarDispatch.readState(tx,workspaceId,id,receipt.attemptId);
        if(receipt.state==='paused')return receipt.state;
        const blocker=await calendarPublication.readBlockingPublication(tx,workspaceId,id);
        if(!blocker)return receipt.state;
        const prior=await calendarPublication.readStatus(tx,workspaceId,blocker);
        if(!prior.attemptId)return prior.state==='paused'?'paused':'queued';
        const state=await calendarDispatch.readState(tx,workspaceId,blocker,prior.attemptId);
        return state==='cancelled'?'blocked':state==='confirmed'?'queued':state;
      }
      async function authorizeWorkflowHttp(tx,intent,target) {
        const member=await auth.workspaceUser(workspaceId,intent.actorId,tx);
        if (member?.id!==intent.actorId || !hasPermission(member,'automations.manage') ||
          !hasPermission(member,'integrations.manage')) return false;
        const lead=await loadLeadInTransaction(tx,intent.leadId,{lock:true,commercial:true,
          canRead:scope=>canAccessLead(member,scope)});
        if (!lead || lead.channel!=='demo' || lead.created_source!==nativeDemoContactSource || lead.optedOut || lead.handoff) return false;
        const current=await workflowDrafts.selectCurrentHttpTarget(tx,workspaceId,intent,member,workflowValidationTarget);
        return Boolean(current && Object.keys(target).every(key=>target[key]===current[key]));
      }
      function calendarEventRights(tx, member) {
        return {
          readCalendar: id => calendarRecords.readInTransaction(tx, workspaceId, member, id),
          listCalendars: () => calendarRecords.listInTransaction(tx, workspaceId, member),
          canReadLead: canReadArchivedLead(tx, member),
          canEditEvent: (calendar, event) => hasPermission(member,'calendar.manage') && calendar.writable &&
            (event.ownerUserId===member.id || hasPermission(member,'calendar.view_team')),
          lockCalendars: ids => tx.query('SELECT id FROM crm.operation_calendars WHERE workspace_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
            [workspaceId, ids]),
          lockLeads: ids => tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=ANY($2::bigint[]) ORDER BY id FOR SHARE',
            [workspaceId, ids])
        };
      }
      async function readActiveCompanyMaterials(tx){
        const {entries}=await companyArchive.readCatalogInTransaction(tx,workspaceId,{includeProfile:false,includeEntries:true});
        const archive=await companyMaterials.applyArchiveRemovals(tx,workspaceId,entries);
        const native=await companyMaterials.catalogInTransaction(tx,workspaceId);
        const files=native.concat(archive);
        if(files.length>20||new Set(files.map(file=>file.id)).size!==files.length)throw new RequestError(409,'O catálogo de materiais precisa ser conciliado.');
        return files;
      }
      const logoLookup=files=>id=>files.find(file=>file.id===id&&file.kind==='logo');
      async function readCurrentCompanyProfile(tx,files){
        const current=await companyProfiles.readInTransaction(tx,workspaceId,logoLookup(files));
        if(current)return current;
        const {profile}=await companyArchive.readCatalogInTransaction(tx,workspaceId,{includeProfile:true});
        if(profile.logoId&&!logoLookup(files)(profile.logoId))throw new RequestError(409,'O vínculo do logotipo precisa ser conciliado.');
        return {...profile,version:0,shareWithAgents:profile.originalShareWithAgents??false,publicationPaused:true};
      }
      function saveCompanyData(tx,member,input,commandId,loadFiles){
        return companyProfiles.saveInTransaction(tx,workspaceId,member,input,commandId,{
          loadBaseline:()=>companyArchive.readCatalogInTransaction(tx,workspaceId,{includeProfile:true,includeBaseline:true}),
          confirmLogo:async id=>logoLookup(await loadFiles())(id)
        });
      }
      function readEmailArchive(tx, member, query, messageBatchId, additionalMessages) {
        return archivedEmail.readInTransaction(tx, workspaceId, member, query, canReadArchivedLead(tx, member), { messageBatchId,
          operational: true, additionalMessages,
          loadAttachments: (parent, id) => archivedEmailAttachments.listInTransaction(tx, workspaceId, parent, id) });
      }
      function mutateArchivedEmail(requireEditor, operation) {
        let linkChanged = false;
        return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
          const member=await requireEditor(tx);
          const result=await operation(tx,member,canReadArchivedLead(tx,member));
          if (result.changed) { linkChanged=true;pendingArchiveLinks+=1; }
          return result;
        }).finally(()=>{
          if(linkChanged){
            pendingArchiveLinks-=1;
            archiveMailVersion+=1;
            archiveMailEpoch=randomUUID();
          }
        });
      }
      async function emailForAssociation(tx, member, id, canReadLead) {
        const {message} = await archivedEmail.readInTransaction(tx,workspaceId,member,{id},canReadLead,
          {operational:true,includeLinkCoordinates:true}) ?? {};
        if(!message)throw new RequestError(404,'E-mail indisponível para este acesso.');
        return message;
      }
      function taskRights(tx, member) {
        const canReadLead = canReadArchivedLead(tx, member);
        return {
          canReadLead,
          findAssignee: id => auth.workspaceUser(workspaceId, id, tx),
          readArchived: async id => (await archivedTasks.readArchivedInTransaction(tx, workspaceId, member, { id }, canReadLead,
            { includeArchivePointer: true }))[0]
        };
      }
      async function executeLocalWorkflow(tx,command,actor,resume,requireActor) {
        if(!actor || !hasPermission(actor,'automations.manage'))throw new RequestError(403,'Seu acesso não permite executar automações.');
        const lead=await loadLeadInTransaction(tx,command.leadId,
          {lock:true,commercial:true,canRead:candidate=>canAccessLead(actor,candidate)});
        if(!lead)throw new RequestError(404,'Lead indisponível para este acesso.');
        if(lead.channel!=='demo'||lead.created_source!==nativeDemoContactSource){
          throw new RequestError(409,'Escolha um contato criado na conversa de demonstração.');
        }
        if((resume?.inbound || resume?.pending && resume.webhook) && (lead.optedOut || lead.handoff)){
          throw new RequestError(409,'A conversa está indisponível para o efeito da automação.');
        }
        let messageStage = lead.stage;
        return workflowDrafts.runLocalInTransaction(tx,workspaceId,actor,command,{
          lead,
          selectPublication:requireActor && workflowValidationTarget,
          reauthorizePublication:async()=>{
            const refreshed=await requireActor(tx);
            if (refreshed.id!==actor.id || !canAccessLead(refreshed,lead)) throw new RequestError(403,'A conversa está indisponível para este acesso.');
            return refreshed;
          },
          editLabels:(step,execution)=>display.editLabels(tx,workspaceId,command.leadId,actor.id,step,execution),
          async moveStage(step,commandId) {
            if(step.pipelineId&&step.pipelineId!==lead.pipeline_id){
              throw new RequestError(409,'Escolha uma etapa do funil atual desta conversa.');
            }
            const moved=await changeCommercialPosition(tx,command.leadId,lead,{stage:step.stageId},actor,commandId);
            messageStage = moved.stageId;
            return moved.stageRevision;
          },
          async recordMessage(step, commandId) {
            if (lead.optedOut || lead.handoff) throw new RequestError(409, 'A conversa está com o envio por automação pausado.');
            const body = renderLocalWorkflowMessage(step.body, { ...lead, stage: messageStage });
            const { messageId } = await repository.appendMessageInTransaction(tx, workspaceId, command.leadId, {
              direction: 'out', body, externalId: 'workflow:' + commandId, createdAt: new Date().toISOString(),
              metadata: { account: 'demo', channelId: 'demo', senderUserId: actor.id, senderKind: 'automation',
                localWorkflowCommandId: commandId }
            }, { workflowCommandId: commandId });
            return messageId;
          }
        },resume);
      }
      function workflowInputConfigured(actorId, { id, version, leadId }, connectionId) {
        return workflowInputScope?.workspaceId === workspaceId && workflowInputScope.actorId === actorId
          && workflowInputScope.workflowId === id && String(workflowInputScope.version) === String(version)
          && workflowInputScope.leadId === leadId && workflowInputScope.connectionId === connectionId;
      }
      function inboxFlowConfigured(actorId,id,version,type) {
        return workflowInbox?.workspaceId===workspaceId && workflowInbox.actorId===actorId
          && workflowInbox.flows.some(flow=>flow.id===id && String(flow.version)===String(version) && flow.type===type);
      }
      function workflowWaitSourceAllowed(actor,command,wait) {
        if (command.waitSource==='inbox') {
          return wait?.inbound && inboxFlowConfigured(actor.id,wait.id,wait.revision,wait.inbound.type);
        }
        return command.waitSource==='webhook' && wait?.webhook && hasPermission(actor,'integrations.manage')
          && workflowInputConfigured(actor.id,command,wait.webhook.connectionId);
      }
      async function applyInboxTrigger(tx,contactId,inboundId,body,first) {
        if(workspaceId!==workflowInbox?.workspaceId)return;
        const actor=await auth.workspaceUser(workspaceId,workflowInbox.actorId,tx);
        if(!hasPermission(actor,'automations.manage'))return;
        const lead=await loadLeadInTransaction(tx,contactId,{commercial:true,canRead:candidate=>canAccessLead(actor,candidate)});
        if(!lead || lead.channel!=='demo' || lead.created_source!==nativeDemoContactSource || lead.optedOut || lead.handoff)return;
        const flow=await workflowDrafts.selectInboxTrigger(tx,workspaceId,actor,{first,body},workflowInbox.flows);
        if(!flow)return;
        await tx.query('SAVEPOINT workflow_inbox_effect');
        try {
          const messageId=String(inboundId);
          await executeLocalWorkflow(tx,{id:flow.id,leadId:Number(contactId),version:flow.version,
            commandId:workflowInputCommandId(workspaceId,'inbox:'+flow.id,messageId)},actor,{inbound:{type:flow.type,messageId}});
          await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
        } catch(error) {
          await tx.query('ROLLBACK TO SAVEPOINT workflow_inbox_effect');
          if (![400,403,404,409].includes(error.status)) throw error;
        }
        await tx.query('RELEASE SAVEPOINT workflow_inbox_effect');
      }
      let ticking = false, pendingUpdate, lastCalendarFailureAt = 0, lastWorkflowHttpFailureAt = 0;
      let tickingWorkflowWaits=false,lastWorkflowFailure=0;
      function reportWaitFailure() {
        if(Date.now()-lastWorkflowFailure>=60000) {
          lastWorkflowFailure=Date.now();
          console.error('Falha ao conciliar a espera de automação.');
        }
      }
      const archiveMailEvent = () => `event: archived-email\ndata: ${archiveMailEpoch}\n\n`;
      function publishUpdate() {
        if (pendingUpdate || !subscribers.size) return;
        pendingUpdate = setTimeout(() => {
          pendingUpdate = undefined;
          for (const response of subscribers) {
            const frame = 'event: inbox\ndata: updated\n\n' + (response.crmArchiveMailEvents ? archiveMailEvent() : '');
            void writeAuthorizedInboxEvent(response, frame);
          }
        }, 100).unref();
      }
      return {
        crm, workspaceId, loadLead, archiveMailEvent, durableManualSend: durable.accept, cancelDurableSchedule: durable.cancelSchedule,
        ...(oauthValidation && {
          async beginSyntheticOAuth(input, requireAccess) {
            if (input.provider !== 'google' || input.service !== 'calendar' ||
              Object.keys(input).some(key=>!['provider','service'].includes(key))) throw new RequestError(400,'Escolha a agenda de validação.');
            const request=await oauthAuthorization.issue(workspaceId,oauthValidation.registration,requireAccess);
            return {url:oauthValidation.authorizationUrl(request)};
          },
          async finishSyntheticOAuth(input, requireAccess) {
            if (Object.keys(input).some(key=>key!=='ticket')) throw new RequestError(400,'Informe apenas o comprovante da autorização.');
            const expected=oauthValidation.registration;
            const material=await oauthAuthorization.take(workspaceId,input.ticket,requireAccess,(_tx,registration)=>{
              if (Object.keys(expected).some(key=>expected[key]!==registration[key])) throw new RequestError(409,'A configuração do emissor mudou.');
            }, (tx, evidence) => oauthExchanges.begin(tx, workspaceId, evidence));
            let transportApproved=false;
            let result;
            try {
              await requireAccess();
              result=await oauthValidation.exchange(material, async ()=>{
                if(!await oauthExchanges.mayDispatch(workspaceId,material.attemptId,requireAccess)) {
                  throw new RequestError(409,'A tentativa de troca precisa ser conciliada.');
                }
                transportApproved=true;
              });
            } catch(error) {
              await oauthExchanges.settle(workspaceId, material.attemptId, transportApproved ? 'uncertain' : 'cancelled');
              throw error;
            }
            let account;
            try {
              account=await oauthExchanges.settle(workspaceId,material.attemptId,'confirmed',async(tx,attempt)=>{
                const current=await requireAccess(tx);
                if(current.id!==attempt.actorId||current.workspaceId!==workspaceId)throw new RequestError(403,'O titular da autorização mudou.');
                return oauthGrants.record(tx,workspaceId,attempt,result);
              });
            } catch(error) {
              if([401,403].includes(error.status)||error.code==='OAUTH_VALIDATION_GRANT_EXPIRED'){
                await oauthExchanges.settle(workspaceId,material.attemptId,'confirmed');
              }
              throw error;
            }
            if(!account)throw new RequestError(409,'A troca precisa ser conciliada.');
            return {validation:true,service:'calendar',account};
          },
          readSyntheticOAuthAccounts(requireAccess) {
            return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
              const actor=await requireAccess(tx);
              const accounts=await oauthGrants.list(tx,workspaceId,actor.id,
                row => oauthExchanges.confirmsGrant(tx,workspaceId,row,oauthValidation.registration));
              await requireAccess(tx);
              return {providers:[],accounts,canManageApps:false,centralized:true,validation:true,calendarCatalog:true};
            });
          },
          async readSyntheticOAuthCalendars(id, requireAccess) {
            const registration = oauthValidation.registration;
            const read = includeToken => withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
              const actor=await requireAccess(tx);
              const grant=await oauthGrants.readAuthorized(tx,workspaceId,{ id, actorId:actor.id, includeToken,
                checkRegistration: row => oauthExchanges.confirmsGrant(tx,workspaceId,row,registration) });
              await requireAccess(tx);
              if(!grant)throw new RequestError(404,'A autorização de agenda está indisponível.');
              const { rows: [{ eligible }] }=await tx.query('SELECT $1::timestamptz>clock_timestamp() AS eligible',[grant.expiresAt]);
              if(!eligible)throw new RequestError(404,'A autorização de agenda expirou.');
              return grant;
            });
            await read(false);
            const resources=await oauthValidation.readCalendars(()=>read(true));
            await read(false);
            return {resources,validation:true};
          }
        }),
        readOfflineWhatsAppCatalog(options,requireViewer) {
          return withWorkspaceTransaction(reportPool,workspaceId,async tx=>{
            await requireViewer(tx);
            const historical = await readOfflineWhatsAppCatalog(tx, keyProvider, workspaceId, options);
            const local = await whatsappConfiguration.list(tx, workspaceId, options);
            if (!local) return historical;
            const channels = local.channels.map(channel => {
              const online = !channel.archived && !channel.paused && whatsappValidationAdapter?.(workspaceId, channel.id)?.account();
              return online ? { ...channel, state: 'online', validation: true } : channel;
            });
            return { ...historical, defaultChannelId: local.defaultChannelId, channels: [...channels, ...historical.channels] };
          },{readOnlySnapshot:true});
        },
        async mutateWhatsAppConfiguration(command, requireManager) {
          const channel = await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            await requireManager(tx);
            const archived = command.action === 'create'
              ? await readOfflineWhatsAppCatalog(tx, keyProvider, workspaceId, { includeArchived: true }) : null;
            const historicalIds = new Set(archived?.channels.map(item => item.id));
            const result = await whatsappConfiguration.mutate(tx, workspaceId, command, historicalIds);
            if (result.paused) await whatsappSessionAuth.suspendChannel(tx, workspaceId, result.id);
            await requireManager(tx);
            return result;
          });
          publishUpdate();
          return channel;
        },
        readPipelineRoutingArchive(input, requireViewer) {
          return withWorkspaceTransaction(reportPool, workspaceId, async tx => {
            await requireViewer(tx);
            const frozen = await catalogs.readOperationalCatalog(workspaceId, { tx });
            const rules = await readArchivedPipelineRules(tx, keyProvider, workspaceId, frozen);
            if (rules === null) {
              if (input === null) return { rules: [], archived: false, destinations: [] };
              throw new RequestError(409, 'Esta empresa ainda não tem regras de entrada recuperadas.');
            }
            const destinations = routingDestinations(frozen.catalog);
            if (input === null) return { rules, archived: true, destinations };
            return { result: previewRouting(rules, input, destinations), archived: true };
          }, { readOnlySnapshot: true });
        },
        readPipelineRoutingDraft(input, requireViewer) {
          return withWorkspaceTransaction(reportPool, workspaceId, async tx => {
            await requireViewer(tx);
            const { frozen, destinations } = await draftRoutingCatalog(tx);
            const draft = await pipelineRouting.readInTransaction(tx, workspaceId, frozen?.batchId);
            if (input !== null) {
              if (!draft) throw new RequestError(409, 'Salve o rascunho antes de simular a distribuição.');
              const rules = checkedRoutingRules(draft.rules, destinations);
              const result = previewRouting(rules, input, destinations);
              const pipeline = destinations.find(item => item.id === result.pipelineId);
              const stage = pipeline?.stages.find(([id]) => id === result.stageId);
              if (!stage) throw new RequestError(409, 'O destino do rascunho precisa ser revisado.');
              return { result, version: draft.version, destination: { pipeline: pipeline.name, stage: stage[1] } };
            }
            const activation = pipelineActivationView(await pipelineActivation.readCurrentInTransaction(tx, workspaceId));
            if (draft) return { draft, destinations, activation };
            const rules = await readArchivedPipelineRules(tx, keyProvider, workspaceId, frozen);
            return { draft: { version: 0, rules: rules ?? [], updatedAt: null }, destinations, activation };
          }, { readOnlySnapshot: true });
        },
        savePipelineRoutingDraft(input, commandId, requireEditor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const actor = await requireEditor(tx);
            const { frozen, destinations } = await draftRoutingCatalog(tx);
            if (!frozen) throw new RequestError(409, 'Provisione o catálogo de funis antes de preparar a distribuição.');
            return pipelineRouting.saveInTransaction(tx, workspaceId, actor, input, commandId,
              { catalogBatchId: frozen.batchId, destinations });
          });
        },
        readPipelineActivation(requireViewer) {
          return withWorkspaceTransaction(reportPool, workspaceId, async tx => {
            await requireViewer(tx);
            return pipelineActivationView(await pipelineActivation.readCurrentInTransaction(tx, workspaceId));
          }, { readOnlySnapshot: true });
        },
        changePipelineActivation(input, commandId, requireEditor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const actor = await requireEditor(tx);
            return pipelineActivation.setInTransaction(tx, workspaceId, actor, input, commandId, async revision => {
              const { frozen, destinations } = await draftRoutingCatalog(tx);
              const draft = await pipelineRouting.readInTransaction(tx, workspaceId, frozen?.batchId);
              if (!draft || String(draft.version) !== revision) throw new RequestError(409, 'Salve e confira a revisão mais recente.');
              const rules = checkedRoutingRules(draft.rules, destinations);
              if (rules.some(rule => rule.enabled && rule.conditions.some(({ field }) => field === 'emailAccountId'))) {
                throw new RequestError(400, 'Desative as regras por caixa de e-mail antes de ativar a distribuição.');
              }
              previewRouting(rules, {}, destinations);
            });
          });
        },
        readAdConversionArchive(requireViewer) {
          return withWorkspaceTransaction(reportPool, workspaceId, async tx => {
            const viewer = await requireViewer(tx);
            const showRules = hasPermission(viewer, 'ads.manage') && hasPermission(viewer, 'integrations.manage');
            return readArchivedAdConfig(tx, keyProvider, workspaceId, { showRules });
          }, { readOnlySnapshot: true });
        },
        readAdConversionLead(leadId, requireViewer) {
          return withWorkspaceTransaction(reportPool, workspaceId, async tx => {
            const viewer = await requireViewer(tx);
            if (!await canReadArchivedLead(tx, viewer)(leadId)) throw new RequestError(404,'Lead indisponível para este acesso.');
            const showAttribution = hasPermission(viewer,'tracking.view');
            const sales = await firstSales.list(tx, workspaceId, leadId, { showAttribution });
            const deliveries = await readLinkedAdDeliveries(tx, keyProvider, workspaceId, leadId);
            const intents = await conversionIntents.list(tx, workspaceId, leadId, { showAttribution });
            const catalog = currentCatalog();
            return { archiveOnly:true, dispatchPaused:true, deliveries, ...(intents.length && { intents }), sales:sales.map(sale => ({
              ...sale, pipelineName:catalog?.pipelines.find(item => item.id === sale.pipelineId)?.name ?? sale.pipelineId,
              stageName:catalog?.stages.find(item => item.id === sale.stageId && item.pipelineId === sale.pipelineId)?.name ?? sale.stageId
            })) };
          }, { readOnlySnapshot:true });
        },
        ...(conversionRelay && {
          async tickAdConversion() {
            let recovered = false;
            if (Date.now() - conversionReconciledAt > 60_000) {
              const recovery = await conversionDispatch.reconcile(workspaceId, false);
              recovered = Boolean(recovery.rowCount);
              conversionReconciledAt = Date.now();
            }
            const changed = await conversionDispatch.dispatch(workspaceId, async (tx, candidate, record) => {
              if (!isSyntheticConversionClick(candidate.provider, record.clicks)) return false;
              const actorId = await stageMoves.readFirstSaleActor(tx, workspaceId, candidate, record);
              const actor = await auth.workspaceUser(workspaceId, actorId, tx);
              if (!hasPermission(actor, 'leads.edit')) return false;
              const lead = await loadLeadInTransaction(tx, Number(candidate.contactId), {
                lock: true, commercial: true, canRead: scope => canAccessLead(actor, scope)
              });
              return lead?.created_source === nativeDemoContactSource && lead.address.startsWith('conversao-test-')
                && lead.pipeline_id === record.pipelineId && lead.outcome === 'won' && !lead.optedOut;
            });
            if (changed || recovered) publishUpdate();
          }
        }),
        readWorkflowArchive(query,requireViewer) {
          return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
            await requireViewer(tx);
            return readArchivedWorkflowDirectory(tx,keyProvider,workspaceId,query);
          });
        },
        readWorkflowHistory(query, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            if (!hasPermission(member, 'leads.view_all')
              || !(hasPermission(member, 'leads.view') || hasPermission(member, 'inbox.view'))) {
              throw new RequestError(403, 'O histórico arquivado exige acesso a todos os leads da empresa.');
            }
            return readArchivedWorkflowHistory(tx, keyProvider, workspaceId, query, canReadArchivedLead(tx, member));
          });
        },
        readWorkflowDrafts({ id, after }, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            if (!id) return workflowDrafts.listInTransaction(tx, workspaceId, after);
            const flow = await workflowDrafts.readInTransaction(tx, workspaceId, member, id, workflowValidationTarget);
            if (!flow || !hasPermission(member, 'automations.manage')) return flow;
            const { id: workflowId, version, trigger } = flow;
            const inbox = inboxFlowConfigured(member.id, workflowId, version, trigger.type);
            const webhook = trigger.type === 'webhook' && workflowInputScope && hasPermission(member, 'integrations.manage')
              && workflowInputConfigured(member.id, { id: workflowId, version, leadId: workflowInputScope.leadId },
                workflowInputScope.connectionId) && await canReadArchivedLead(tx, member)(workflowInputScope.leadId);
            if (!inbox && !webhook) return flow;
            const plan = localWorkflowPlan(flow.graph);
            if (!plan?.fieldsComplete || !plan.connected || plan.delay === null) return flow;
            return { ...flow, ...(inbox ? { validationInboxWait: true } : { validationWebhookWait: true }) };
          });
        },
        mutateWorkflowDraft(command, requireEditor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireEditor(tx);
            return workflowDrafts.mutateInTransaction(tx, workspaceId, member, command, workflowValidationTarget);
          });
        },
        simulateWorkflowDraft(id, input, requireEditor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx =>
            workflowDrafts.simulateInTransaction(tx, workspaceId, await requireEditor(tx), id, input));
        },
        async runWorkflowInput({ workspaceId: eventWorkspace, actorId, workflowId, leadId, version, connectionId, eventId }) {
          const command = { id:workflowId, leadId, version };
          if (eventWorkspace !== workspaceId || !workflowInputConfigured(actorId, command, connectionId)) {
            throw unavailableWorkflowInput();
          }
          await withWorkspaceTransaction(writerPool,workspaceId,async tx => {
            const actor = await auth.workspaceUser(workspaceId,actorId,tx);
            if (!hasPermission(actor,'automations.manage') || !hasPermission(actor,'integrations.manage')) throw unavailableWorkflowInput();
            const commandId = workflowInputCommandId(workspaceId,connectionId,eventId);
            await executeLocalWorkflow(tx,{...command,commandId},actor,{webhook:{connectionId,eventId}});
          });
          publishUpdate();
        },
        runLocalWorkflow(command, requireActor) {
          return withWorkspaceTransaction(writerPool,workspaceId,async tx=>executeLocalWorkflow(tx,command,await requireActor(tx),undefined,requireActor));
        },
        readLocalWorkflowRun(command,requireActor) {
          return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
            const actor=await requireActor(tx);
            if(!await canReadArchivedLead(tx,actor)(command.leadId))throw new RequestError(404,'Lead indisponível para este acesso.');
            if(command.publication){
              const receipt=await workflowDrafts.readHttpStatusInTransaction(tx,workspaceId,actor,command);
              const refreshed=await requireActor(tx);
              if(refreshed.id!==actor.id || !hasPermission(refreshed,'integrations.manage') ||
                !await canReadArchivedLead(tx,refreshed)(command.leadId)) {
                throw new RequestError(404,'A execução está indisponível para este acesso.');
              }
              return receipt;
            }
            const commandId=await workflowDrafts.latestLocalWaitCommand(tx,workspaceId,actor,command);
            if(!commandId)return null;
            const wait=command.waitSource && await workflowDrafts.readLocalWait(tx,workspaceId,commandId);
            if(command.waitSource && !workflowWaitSourceAllowed(actor,command,wait)) {
              throw new RequestError(404,'Espera indisponível para este acesso.');
            }
            return executeLocalWorkflow(tx,{...command,commandId},actor,{replayOnly:true,inbound:wait?.inbound,webhook:wait?.webhook});
          });
        },
        resumeRestoredWorkflowWait(command, requireActor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const actor = await requireActor(tx);
            if (!await canReadArchivedLead(tx, actor)(command.leadId)) throw new RequestError(404, 'Lead indisponível para este acesso.');
            const lead=command.waitSource && await loadLeadInTransaction(tx,command.leadId,{
              commercial:true,lock:true,canRead:value=>canAccessLead(actor,value)
            });
            const authorizeSource=command.waitSource ? wait=>lead?.channel==='demo' &&
              lead.created_source===nativeDemoContactSource && !lead.optedOut && !lead.handoff &&
              workflowWaitSourceAllowed(actor,command,wait) : undefined;
            return workflowDrafts.resumeRestoredWaitInTransaction(tx, workspaceId, actor, command, authorizeSource);
          });
        },
        async tickWorkflowWaits() {
          if(tickingWorkflowWaits)return;
          tickingWorkflowWaits=true;
          try {
            const decision=await withWorkspaceTransaction(writerPool,workspaceId,async tx=>
              workflowDrafts.processLocalWaitInTransaction(tx,workspaceId,async (command,actorId,resume)=>{
                if(resume.inbound && !inboxFlowConfigured(actorId,command.id,command.version,resume.inbound.type)) {
                  throw new RequestError(409,'O perfil da automação de caixa está indisponível.');
                }
                const actor=await auth.workspaceUser(workspaceId,actorId,tx);
                if (resume.webhook && (!hasPermission(actor,'integrations.manage')
                  || !workflowInputConfigured(actorId, command, resume.webhook.connectionId))) throw unavailableWorkflowInput();
                return executeLocalWorkflow(tx,command,actor,resume);
              }));
            if(decision==='applied')publishUpdate();
            if(decision==='retry')reportWaitFailure();
          } catch {
            reportWaitFailure();
          } finally { tickingWorkflowWaits=false; }
        },
        readSavedReplyArchive({ after, id }, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            await requireViewer(tx);
            return id ? readSavedReplyAttachment(tx,keyProvider,workspaceId,id)
              : readSavedReplyLibrary(tx,keyProvider,workspaceId,after);
          });
        },
        savedReplyVersion: () => savedReplyVersion,
        savedReplyReceipt(commandId, requestFingerprint, requireManager) {
          return withWorkspaceTransaction(writerPool,workspaceId,async tx =>
            readSavedReplyReceipt(tx,keyProvider,workspaceId,await requireManager(tx),commandId,requestFingerprint));
        },
        async mutateSavedReply(command, requireManager) {
          const result = await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireManager(tx);
            return command.id ? retireSavedReply(tx,keyProvider,workspaceId,member,command.id,command.commandId)
              : createSavedReply(tx,keyProvider,workspaceId,member,command);
          });
          if (command.id) savedReplyVersion++;
          return result;
        },
        readCompanyArchive(options,requireViewer) {
          return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
            await requireViewer(tx);
            const materials=await readActiveCompanyMaterials(tx);
            const files=materials.map(companyMaterials.publicMetadata).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)||a.id.localeCompare(b.id));
            const profile=options.includeProfile?await readCurrentCompanyProfile(tx,materials):undefined;
            return {files,...(options.includeProfile?{profile}:{}),storage:'postgres',archiveOnly:false,profileWritable:true,filesWritable:true};
          });
        },
        saveCompanyProfile(input,commandId,requireActor) {
          return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
            const member=await requireActor(tx);
            let materials;
            return saveCompanyData(tx,member,input,commandId,()=>materials??=readActiveCompanyMaterials(tx));
          });
        },
        uploadCompanyMaterial(upload,commandId,profileVersion,requireActor) {
          return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
            const member=await requireActor(tx);
            const loadFiles=()=>readActiveCompanyMaterials(tx);
            const {file,logo,replayed}=await companyMaterials.uploadInTransaction(tx,workspaceId,member,upload,commandId,profileVersion,loadFiles);
            const materials=await loadFiles();
            let profile=await readCurrentCompanyProfile(tx,materials);
            if(logo&&!replayed&&profile.logoId!==logo.id){
              const profileCommand=deterministicImportBatchId(['company-material-profile','upload',workspaceId,commandId]);
              profile=await saveCompanyData(tx,member,{version:profileVersion,logoId:logo.id},profileCommand,()=>materials);
            }
            return { file,profile };
          });
        },
        deleteCompanyMaterial(id,commandId,requireActor) {
          return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
            const member=await requireActor(tx);
            let materials;
            const loadFiles=()=>materials??=readActiveCompanyMaterials(tx);
            const result=await companyMaterials.deleteInTransaction(tx,workspaceId,member,id,commandId,loadFiles,async file=>{
              const profile=await readCurrentCompanyProfile(tx,await loadFiles());
              if(profile.logoId!==file.id)return;
              const profileCommand=deterministicImportBatchId(['company-material-profile','remove',workspaceId,commandId]);
              await saveCompanyData(tx,member,{version:profile.version,logoId:null},profileCommand,loadFiles);
            });
            companyMaterialsVersion+=1;
            return {...result,profile:await readCurrentCompanyProfile(tx,await readActiveCompanyMaterials(tx))};
          });
        },
        companyMaterialsVersion:()=>companyMaterialsVersion,
        assertCompanyMaterialsVersion(version){
          if(version!==companyMaterialsVersion)throw new RequestError(409,'Os materiais foram alterados. Atualize a consulta.');
        },
        async readCompanyArchiveFile(id,requireViewer) {
          let file;
          try{
            return await withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
              await requireViewer(tx);
              const selected=(await readActiveCompanyMaterials(tx)).find(record=>record.id===id);
              if(!selected)throw new RequestError(404,'Arquivo indisponível para este acesso.');
              file=selected.nativeId?await companyMaterials.downloadInTransaction(tx,workspaceId,id)
                :await companyArchive.downloadInTransaction(tx,workspaceId,id);
              if(!file)throw new RequestError(404,'Arquivo indisponível para este acesso.');
              return file;
            });
          }catch(error){file?.bytes.fill(0);throw error;}
        },
        async readMeetingArchive(query, requireViewer, options) {
          const read = (tx, member) =>
            meetingArchive.readArchiveInTransaction(tx, workspaceId, member, query, canReadArchivedLead(tx, member), options);
          if (options?.exportMaximumBytes !== undefined) {
            const member = await requireViewer();
            return withWorkspaceTransaction(reportPool, workspaceId, tx => read(tx, member), { readOnlySnapshot:true });
          }
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => read(tx, await requireViewer(tx)));
        },
        readCalendarArchive(query, requireViewer, { includeIcsUid = false, complete = false } = {}) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            if (!query) return calendarArchive.listCalendarsInTransaction(tx, workspaceId, member);
            const rights = calendarEventRights(tx, member);
            if (query.id) {
              const event = await calendarEvents.readInTransaction(tx, workspaceId, query.id, rights, { includeIcsUid, readPublicationState:includeIcsUid?undefined:readCalendarPublicationState });
              if (event) return [event];
            }
            const historical = await calendarArchive.readArchivedInTransaction(tx, workspaceId, member, query, rights.canReadLead, { includeIcsUid, complete });
            if (query.id) return historical;
            const native = await calendarEvents.listInTransaction(tx, workspaceId, query, rights, { complete });
            const events = native.concat(historical);
            if (complete && events.length > 1000) throw new RequestError(422, 'Os compromissos excedem o limite da exportação.');
            return events.sort((a,b)=>Date.parse(a.start)-Date.parse(b.start)||a.id.localeCompare(b.id)).slice(0,1000);
          });
        },
        readCalendarCatalog(id, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            if (id) {
              const record = await calendarRecords.readInTransaction(tx, workspaceId, member, id);
              if (record) return [record];
            }
            const historical = await calendarArchive.listCalendarsInTransaction(tx, workspaceId, member);
            if (id) return historical.filter(calendar => calendar.id === id);
            const writable = await calendarRecords.listInTransaction(tx, workspaceId, member);
            const ids = new Set(historical.map(calendar => calendar.id));
            if (writable.some(calendar => ids.has(calendar.id))) throw new RequestError(409, 'Os registros de agenda precisam ser conciliados.');
            return writable.concat(historical).sort((a,b) => a.name.localeCompare(b.name,'pt-BR') || a.id.localeCompare(b.id));
          });
        },
        readCalendarPeriodExport(calendarId, { from, to }, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            const rights = calendarEventRights(tx, member);
            const local = await rights.readCalendar(calendarId);
            const archived = (await calendarArchive.listCalendarsInTransaction(tx, workspaceId, member)).find(item => item.id === calendarId);
            if (local && archived) throw new RequestError(409, 'Os registros de agenda precisam ser conciliados.');
            const calendar = local ?? archived;
            if (!calendar) throw new RequestError(404, 'Agenda indisponível para este acesso.');
            const query = { calendarId, from, to };
            const events = local ? await calendarEvents.listInTransaction(tx, workspaceId, query, rights, { includeIcsUid:true })
              : await calendarArchive.readArchivedInTransaction(tx, workspaceId, member, query, rights.canReadLead, { includeIcsUid:true });
            if (events.length > 500) throw new RequestError(422, 'O período tem mais de 500 compromissos visíveis. Escolha um período menor.');
            return { name:calendar.name, events };
          }, { readOnlySnapshot:true });
        },
        importCalendarIcs(calendarId, content, requireActor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireActor(tx);
            return calendarEvents.importIcsInTransaction(tx, workspaceId, member, calendarId, content, calendarEventRights(tx, member));
          });
        },
        mutateCalendar(command, requireActor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireActor(tx);
            const result = await calendarRecords.mutateInTransaction(tx, workspaceId, member, command,
              id => auth.workspaceUser(workspaceId, id, tx));
            calendarAccessVersion += 1;
            return result;
          });
        },
        mutateCalendarEvent(command, requireActor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireActor(tx);
            const rights = calendarEventRights(tx, member);
            if (calendarValidationDestination) rights.selectPublication = ({ id, calendarId, actorId, status }) =>
              calendarValidationDestination({ tx, workspaceId, eventId:id, calendarId, actorId, status });
            const { event, visibilityChanged } = await calendarEvents.mutateInTransaction(tx, workspaceId, member, command, rights);
            if (visibilityChanged) calendarAccessVersion += 1;
            if (!calendarValidationDestination) return event;
            const current=await requireActor(tx);
            const reopened=await calendarEvents.readInTransaction(tx,workspaceId,event.id,calendarEventRights(tx,current),{
              readPublicationState:readCalendarPublicationState
            });
            if(!reopened)throw new RequestError(404,'Compromisso indisponível para este acesso.');
            return reopened;
          });
        },
        readCalendarAvailability(id, query, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            return calendarEvents.availabilityInTransaction(tx, workspaceId, id, query, calendarEventRights(tx, member));
          });
        },
        calendarAccessVersion: () => calendarAccessVersion,
        assertCalendarAccessVersion(version) {
          if (version !== calendarAccessVersion) throw new RequestError(409, 'A visibilidade das agendas mudou. Atualize o painel.');
        },
        listEmailDirectory(accountId, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            const validationId = syntheticEmailMailbox.id;
            const validation = (!accountId || accountId === validationId)
              && (outboundRelay || await outboundEmail.hasHistory(tx, workspaceId, validationId))
              && !await emailDirectory.hasMailboxId(tx, workspaceId, validationId);
            const accounts = await emailDirectory.listInTransaction(tx, workspaceId, member,
              { accountId, includeArchived: true });
            if (validation) accounts.push({ ...syntheticEmailMailbox, active: Boolean(outboundRelay), verified: Boolean(outboundRelay),
              syncEnabled: false, busy: false });
            if (!accountId || accountId === validationImapAccountId) {
              const imap = await imapMailbox(tx);
              if (canReadMailbox(member, imap)) accounts.push(imap);
            }
            return accounts;
          });
        },
        readOperationalTasks(query, requireViewer, { complete = false } = {}) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            const rights = taskRights(tx, member);
            if (query.id) {
              const current = await taskRecords.readInTransaction(tx, workspaceId, member, query.id, rights);
              if (current) return [current];
              return archivedTasks.readArchivedInTransaction(tx, workspaceId, member, { id: query.id }, rights.canReadLead);
            }
            const current = await taskRecords.listInTransaction(tx, workspaceId, member, query, rights, { complete });
            const historical = await archivedTasks.readArchivedInTransaction(tx, workspaceId, member, query, rights.canReadLead, { complete });
            const tasks = current.concat(historical);
            if (complete && tasks.length > 1000) throw new RequestError(422, 'As tarefas excedem o limite da exportação.');
            return tasks.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt)
              || Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(0, 1000);
          });
        },
        mutateTask(command, requireActor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireActor(tx);
            return taskRecords.mutateInTransaction(tx, workspaceId, member, command, taskRights(tx, member));
          });
        },
        readTaskAlerts(requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            const current = await taskNotifications.listInTransaction(tx, workspaceId, member, canReadArchivedLead(tx, member));
            const historical = await archivedAlerts.readArchivedInTransaction(tx, workspaceId, member, references =>
              archivedTasks.readArchivedInTransaction(tx, workspaceId, member, { mine: '1' }, canReadArchivedLead(tx, member), { references }));
            return current.concat(historical).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 100);
          });
        },
        acknowledgeTaskAlert(id, requireActor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireActor(tx);
            return taskNotifications.acknowledgeInTransaction(tx, workspaceId, member, id, canReadArchivedLead(tx, member));
          });
        },
        async tickTaskAlerts() {
          if (tickingTaskAlerts) return;
          tickingTaskAlerts = true;
          try {
            const result = await withWorkspaceTransaction(writerPool, workspaceId, tx =>
              taskNotifications.generateInTransaction(tx, workspaceId, Date.now(), taskAlertCursor, {
                resolveRecipient: id => auth.workspaceUser(workspaceId, id, tx),
                canReadLead: (member, id) => canReadArchivedLead(tx, member)(id)
              }));
            taskAlertCursor = result.after;
            if (result.unreadable && Date.now() - taskAlertFailureReportedAt >= 60000) {
              taskAlertFailureReportedAt = Date.now();
              console.error('Há revisões de tarefas cuja leitura exige verificação para gerar alertas.');
            }
            if (result.created) publishUpdate();
          } finally { tickingTaskAlerts = false; }
        },
        readArchivedEmail(query, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            const accountId = syntheticEmailMailbox.id;
            const hasValidation = (!query.accountId || query.accountId === accountId)
              && (outboundRelay || await outboundEmail.hasHistory(tx, workspaceId, accountId))
              && !await emailDirectory.hasMailboxId(tx, workspaceId, accountId);
            const canReadLead = canReadArchivedLead(tx, member);
            if (query.accountId === validationImapAccountId || (query.id && !query.accountId)) {
              const imap = await imapMailbox(tx);
              if (query.direction && !['in','out'].includes(query.direction)) throw new RequestError(400, 'O filtro de e-mail é inválido.');
              if (canReadMailbox(member, imap)) {
                let leadId = null;
                if (query.leadId !== undefined) {
                  try { leadId = postgresRecordId(query.leadId); }
                  catch { throw new RequestError(400, 'O filtro de contato é inválido.'); }
                  if (!await canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível.');
                }
                const unmatched=[true,'1','true'].includes(query.unmatched);
                if (query.id && query.direction!=='out') {
                  const message=await imapHistory.detail(tx,workspaceId,imap,member,query.id,canReadLead);
                  if(message && (leadId===null || String(message.leadId)===leadId) && (!unmatched || message.leadId===null)){
                    const address=message.from?.length===1 ? canonicalEmail(message.from[0].address) : null;
                    const reply=address && message.leadId && imap.syntheticOutbound && await authorizeOutbound(tx,member,{
                      accountId:imap.id,leadId:message.leadId,to:address,inReplyTo:message.id
                    });
                    return {message:{...message,...(reply && !reply.lead.optedOut && {canReply:true})}};
                  }
                }
                const sent=query.direction==='in' || unmatched ? null : await outboundEmail.read(tx,workspaceId,
                  {...query,accountId:imap.id,leadId},canReadLead);
                if(query.id && sent)return {message:sent};
                if(query.accountId===validationImapAccountId){
                  if(query.id)return null;
                  if(query.direction==='out')return {...pageEmailHistory(sent||[],query.page,query.limit),
                    syntheticOutbound:Boolean(imap.syntheticOutbound)};
                  if(!sent?.length)return imapHistory.page(tx,workspaceId,imap,member,query,canReadLead);
                  const {messages}=await imapHistory.page(tx,workspaceId,imap,member,query,canReadLead,{complete:true});
                  return {...pageEmailHistory(messages.concat(sent),query.page,query.limit),
                    syntheticOutbound:Boolean(imap.syntheticOutbound)};
                }
              } else if (query.accountId === validationImapAccountId && imap) {
                return null;
              }
            }
            const eligible = hasValidation && ![true, '1', 'true'].includes(query.unmatched) && (!query.direction || query.direction === 'out');
            if (query.accountId === accountId && hasValidation) {
              if (query.direction && !['in','out'].includes(query.direction)) throw new RequestError(400, 'O filtro de e-mail é inválido.');
              const leadId = query.leadId === undefined ? null : Number(query.leadId);
              if (leadId !== null && (!Number.isSafeInteger(leadId) || leadId < 1)) throw new RequestError(400, 'Informe um contato válido.');
              if (leadId !== null && !await canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível para este acesso.');
              const attempt = eligible && await outboundEmail.read(tx, workspaceId, { ...query, accountId, leadId },
                canReadLead);
              return query.id ? (attempt ? { message: attempt } : null) : { ...pageEmailHistory(attempt || [], query.page, query.limit),
                syntheticOutbound: Boolean(outboundRelay) };
            }
            if (query.id && !query.accountId && eligible && query.leadId === undefined) {
              const attempt = await outboundEmail.read(tx, workspaceId, { ...query, accountId }, canReadLead);
              if (attempt) return { message: attempt };
            }
            const imap=!query.accountId ? await imapMailbox(tx) : null;
            const visibleImap=canReadMailbox(member,imap);
            const extra=!query.accountId ? async ({selectedLead,includeLinked,direction})=>{
              const combined=eligible && includeLinked && direction!=='in'
                ? await outboundEmail.read(tx,workspaceId,{...query,accountId,leadId:selectedLead},canReadLead) : [];
              if(visibleImap && direction!=='out'){
                const inbound=await imapHistory.page(tx,workspaceId,imap,member,query,canReadLead,{complete:true});
                combined.push(...inbound.messages);
              }
              if(visibleImap && includeLinked && direction!=='in' && ![true,'1','true'].includes(query.unmatched)){
                const sent=await outboundEmail.read(tx,workspaceId,{...query,accountId:imap.id,leadId:selectedLead},canReadLead);
                combined.push(...sent);
              }
              return combined;
            } : undefined;
            const result=await readEmailArchive(tx,member,query,null,extra);
            const canSend=outboundRelay && hasValidation || !query.accountId && visibleImap && imap.syntheticOutbound;
            return result && {...result,...(canSend && {syntheticOutbound:true})};
          });
        },
        ...(imapValidation?.workspaceId === workspaceId && {
          imapEmailAccountId: validationImapAccountId,
          async syncImapEmail(requireViewer) {
            const member = await withWorkspaceTransaction(writerPool, workspaceId, tx => requireImapSync(tx, requireViewer));
            if (imapSyncBusy) throw new RequestError(409, 'A sincronização desta caixa está em andamento.');
            imapSyncBusy = true;
            let result;
            try {
              result = await imapValidation.sampler.sync(inboundEmail, workspaceId, validationImapAccountId, {
                authorize: async tx => {
                  const current = await requireImapSync(tx, requireViewer);
                  if (current.id !== member.id) throw new RequestError(403, 'O acesso mudou durante a sincronização.');
                  await imapHistory.bindMailbox(tx, workspaceId, imapValidation.mailbox);
                },
                project: (tx, uidValidity, message) => imapHistory.project(tx, workspaceId, validationImapAccountId, uidValidity, message)
              });
            } catch (error) {
              if (error.code === 'IMAP_VALIDATION_FAILED') throw new RequestError(502, 'O servidor IMAP não confirmou um lote completo.');
              throw error;
            } finally { imapSyncBusy = false; }
            if (result.status === 'stale') throw new RequestError(409, 'A caixa mudou durante a sincronização. Tente novamente.');
            if (result.status === 'committed') {
              archiveMailVersion += 1;
              archiveMailEpoch = randomUUID();
              publishUpdate();
            }
            return { imported: result.imported, remainingBackfill: result.remainingBackfill ? 1 : 0 };
          }
        }),
        ...(dispatchOutbound && {
          async sendOutboundEmail(input, commandId, requireSender) {
            const command = validateEmailOutbound(input, commandId);
            return outboundEmail.enqueue(workspaceId, command, async tx => {
              const member = await requireSender(tx);
              const authorized = await authorizeOutbound(tx, member, command);
              if (!authorized) throw new RequestError(404, 'Caixa ou destinatário indisponível para este acesso.');
              if (authorized.lead.optedOut) throw new RequestError(409, 'O contato não autoriza o envio de mensagens.');
              return {actorId:member.id,fromAddress:authorized.fromAddress,mailboxRevision:authorized.mailboxRevision,
                replyMessageId:authorized.replyMessageId};
            });
          },
          async tickOutbound() {
            let reconciled = false;
            if (Date.now() - outboundReconciledAt > 60_000) {
              const recovery = await outboundEmail.reconcile(workspaceId, { startup: false });
              outboundReconciledAt = Date.now();
              reconciled = Boolean(recovery.rowCount);
            }
            const changed = await outboundEmail.dispatch(workspaceId, async (tx, pending) => {
              const member=await auth.workspaceUser(workspaceId,pending.actorId,tx);
              const authorized=await authorizeOutbound(tx,member,pending);
              return Boolean(authorized && !authorized.lead.optedOut && authorized.fromAddress===pending.fromAddress &&
                authorized.mailboxRevision===pending.mailboxRevision && authorized.replyMessageId===pending.replyMessageId);
            });
            if (changed || reconciled) {
              archiveMailEpoch = randomUUID();
              publishUpdate();
            }
          }
        }),
        archiveMailVersion: () => archiveMailVersion,
        assertArchiveMailVersion(version) {
          if (pendingArchiveLinks || archiveMailVersion !== version) throw new RequestError(409, 'O histórico de e-mails mudou. Atualize a caixa.');
        },
        linkArchivedEmail({ id, leadId }, requireEditor) {
          return mutateArchivedEmail(requireEditor,async (tx,member,canReadLead)=>{
            if (!await canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível para este acesso.');
            const loadAddress = async () => leadEmail(await repository.readContactInTransaction(tx, workspaceId, leadId, { maximumBytes:65536 }));
            const imap = await imapMailbox(tx);
            if (canReadMailbox(member, imap)) {
              const linked = await imapHistory.bindLead(tx, workspaceId, imap, member, id, leadId, loadAddress, canReadLead);
              if (linked !== null) return { message:{ id, leadId }, changed:linked };
            }
            const message=await emailForAssociation(tx,member,id,canReadLead);
            if (message.leadId === leadId) return { message: { id, leadId }, changed: false };
            if (message.leadId !== null || !message.archiveBatchId) throw new RequestError(409, 'O e-mail já tem vínculo. Atualize o histórico.');
            if (!archivedCounterparties(message).has(await loadAddress())) {
              throw new RequestError(409, 'O endereço do contato precisa coincidir com o remetente ou destinatário do e-mail.');
            }
            await archivedEmail.linkInTransaction(tx, workspaceId, member, { batchId:message.archiveBatchId, contactId:String(leadId) });
            return { message: { id, leadId }, changed: true };
          });
        },
        createLeadFromArchivedEmail({id,name,email,pipelineId},requireCreator) {
          return mutateArchivedEmail(requireCreator,async (tx,member,canReadLead)=>{
            if(!canAccessLead(member,{assigned_user_id:member.id}))throw new RequestError(403,'Seu acesso não permite abrir o novo contato.');
            const imap=await imapMailbox(tx);
            const native=canReadMailbox(member,imap)
              ? await imapHistory.detail(tx,workspaceId,imap,member,id,canReadLead,{association:true}) : null;
            const message=native??await emailForAssociation(tx,member,id,canReadLead);
            if(!native&&!message.archiveBatchId)throw new RequestError(409,'Concilie a mensagem antes de criar um contato.');
            const counterparties=archivedCounterparties(message);
            const address=email===undefined&&counterparties.size===1 ? counterparties.values().next().value : canonicalEmail(email);
            if(!address||!counterparties.has(address))throw new RequestError(400,'Informe o endereço da contraparte desta mensagem.');
            const locate=async leadId=>{
              if(!await canReadLead(leadId))throw new RequestError(404,'Contato indisponível para este acesso.');
              return loadLeadInTransaction(tx,leadId,{commercial:true,includeDisplay:false});
            };
            let lead;
            let created=false;
            if(message.leadId!==null){
              lead=await locate(message.leadId);
              if(!lead||(message.archiveCreationAddress??leadEmail(lead))!==address){
                throw new RequestError(409,'O e-mail já está vinculado a outro endereço.');
              }
            } else {
              const {effective,originOnly,restricted}=await canonicalEmails.find(tx,workspaceId,address,canReadLead);
              if(restricted)throw new RequestError(404,'Contato indisponível para este acesso.');
              if(effective.length>1){
                throw new RequestError(409,'Há mais de um lead com este e-mail. Escolha um contato em Vincular lead.');
              }
              if(originOnly){
                throw new RequestError(409,'Concilie o endereço do contato antes de vincular o e-mail.');
              }
              if(effective.length){
                lead=await locate(effective[0]);
                if(!hasPermission(member,'email.manage')&&!hasPermission(member,'leads.edit')){
                  throw new RequestError(403,'Seu acesso não permite vincular o e-mail a um contato existente.');
                }
                if(leadEmail(lead)!==address)throw new RequestError(409,'Confira o endereço atual do contato em Vincular lead.');
              } else {
                const fallback=currentCatalog()?.pipelines.find(item=>item.isDefault&&item.active)?.id;
                if(pipelineId&&pipelineId!==fallback)throw new RequestError(409,'Escolha o funil padrão para criar o contato arquivado.');
                const leadId=await createInboxContact(tx,member,{channel:'email',address,email:address,name},'postgres:email',new Date(),
                  {emailAccountId:message.accountId,route:false,
                    ...(native?{emailImapOriginId:id}:{emailOriginBatchId:message.archiveBatchId})});
                lead=await loadLeadInTransaction(tx,leadId,{commercial:true,includeDisplay:false});
                created=true;
              }
              if(!lead)throw new RequestError(404,'Contato indisponível para este acesso.');
              if(native){
                const linked=await imapHistory.bindLead(tx,workspaceId,imap,member,id,lead.id,async()=>address,canReadLead,{createdContact:created});
                if(!linked)throw new RequestError(409,'O vínculo da mensagem mudou. Atualize a caixa.');
              }else{
                await archivedEmail.linkInTransaction(tx,workspaceId,member,{batchId:message.archiveBatchId,contactId:String(lead.id),
                  creationAddress:address,createdContact:created});
              }
            }
            const {id:leadId,name:leadName,email:contactEmail,channel,pipeline_id,stage}=lead;
            return {changed:message.leadId===null,created,
              lead:{id:leadId,name:leadName,email:contactEmail,channel,pipeline_id,stage},message:{id,leadId}};
          });
        },
        async readArchivedEmailAttachment(id, requireViewer) {
          let file;
          try {
            return await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
              const member = await requireViewer(tx);
              file = await archivedEmailAttachments.downloadInTransaction(tx, workspaceId, id, async (batchId, messageId) =>
                (await readEmailArchive(tx, member, { id: messageId }, batchId))?.message);
              if (!file) {
                const imap = await imapMailbox(tx);
                if (canReadMailbox(member, imap)) {
                  file = await imapHistory.attachment(tx, workspaceId, imap, member, id, canReadArchivedLead(tx, member));
                }
              }
              return file;
            });
          } catch (error) {
            file?.bytes.fill(0);
            throw error;
          }
        },
        readContactHistoryPage(id, before, maximumBytes, checkAccess) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await checkAccess(tx);
            const lead = await loadLeadInTransaction(tx, id, { forExport: true, canRead: value => canAccessLead(member, value), maximumBytes });
            if (lead?.channel !== 'whatsapp' || !hasPermission(member, 'inbox.view')) {
              throw new RequestError(404, 'Contato indisponível para este acesso.');
            }
            return repository.boundedHistoryPageInTransaction(tx, workspaceId, id, before, maximumBytes);
          });
        },
        async readContactEmailHistory(ids, maximumBytes, checkAccess, leadId) {
          const member = await checkAccess();
          const allowed = new Set(ids.map(String));
          const emails = await withWorkspaceTransaction(reportPool, workspaceId, async tx => {
            const canRead = canReadArchivedLead(tx, member);
            const canReadSelection = id => allowed.has(String(id)) && canRead(id);
            const query = leadId === undefined ? {} : { leadId };
            const { messages } = await archivedEmail.readInTransaction(tx, workspaceId, member, query, canReadSelection, {
              operational: true, exportMaximumBytes: maximumBytes,
              loadAttachments: (parent, messageId) => archivedEmailAttachments.listInTransaction(tx, workspaceId, parent, messageId)
            });
            if (leadId === undefined) return messages;

            const mailbox = await imapMailbox(tx);
            if (!canReadMailbox(member, mailbox)) return messages;
            const { messages: summaries } = await imapHistory.page(tx, workspaceId, mailbox, member,
              query, canReadSelection, { complete: true });
            let usedBytes = messages.reduce((size, message) => size + Buffer.byteLength(JSON.stringify(message)), 0);
            const append = message => {
              usedBytes += Buffer.byteLength(JSON.stringify(message));
              if (usedBytes > maximumBytes) throw new RequestError(422, 'O histórico excede o limite de tamanho desta operação.');
              messages.push(message);
            };
            for (const [index, { id }] of summaries.entries()) {
              if (index % 16 === 0) await checkAccess();
              const message = await imapHistory.detail(tx, workspaceId, mailbox, member, id, canReadSelection);
              if (!message) throw new RequestError(409, 'O histórico mudou durante a exportação.');
              append(message);
            }
            const sent = await outboundEmail.read(tx, workspaceId, { accountId: mailbox.id, leadId }, canReadSelection,
              { exportMaximumBytes: Math.max(0, maximumBytes - usedBytes), checkAccess });
            for (const message of sent) append(message);
            return messages;
          }, { readOnlySnapshot: true });
          await checkAccess();
          return emails;
        },
        async *exportableContacts({ leadId, checkAccess, remainingBytes }) {
          const readExportable = id => withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await checkAccess(tx);
            const lead = await loadLeadInTransaction(tx, id, { forExport: true, maximumBytes: remainingBytes(),
              canRead: value => canAccessLead(member, value) });
            return lead && ['email', 'whatsapp'].includes(lead.channel) ? lead : null;
          });
          if (leadId !== undefined) {
            const lead = await readExportable(leadId);
            if (!lead) throw new RequestError(404, 'Contato indisponível para esta exportação.');
            yield lead;
            return;
          }
          let after = '0';
          for (;;) {
            const ids = await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
              await checkAccess(tx);
              return authority.listIdsInTransaction(tx, workspaceId, after);
            });
            if (!ids.length) break;
            for (const id of ids) {
              const lead = await readExportable(id);
              if (lead) yield lead;
            }
            after = ids.at(-1);
          }
        },
        readCampaignDrafts(assertMember) {
          return withCampaignAccess(assertMember, async (tx, member, readContact) => {
            const result = [];
            for (const item of await campaigns.list(tx, workspaceId, readContact)) result.push(await campaignDispatch.summary(tx, workspaceId, item));
            return [...result, ...await campaignArchive.list(tx, workspaceId, readContact)];
          });
        },
        readCampaignDraft(id, assertMember) {
          return withCampaignAccess(assertMember, async (tx, member, readContact) =>
            campaignDispatch.summary(tx, workspaceId, await campaigns.detail(tx, workspaceId, id, readContact)), true);
        },
        draftCampaign(id, input, assertMember) {
          return withCampaignAccess(assertMember, (tx, member, readContact) => campaigns.draft(tx, workspaceId, member.id, id, input, readContact));
        },
        revokeCampaignDraft(id, assertMember) {
          return withCampaignAccess(assertMember, async (tx, member, readContact) => {
            const draft = await campaigns.revoke(tx, workspaceId, member.id, id, readContact);
            await campaignDispatch.cancel(tx, workspaceId, id);
            return campaignDispatch.summary(tx, workspaceId, draft);
          });
        },
        activateCampaign(id, commandId, assertMember) {
          return withCampaignAccess(assertMember, async (tx, member, readContact) => {
            const candidate = await campaigns.dispatchable(tx, workspaceId, id, readContact);
            return campaignDispatch.activate(tx, workspaceId, member.id, commandId, candidate, durable.enqueueCampaign);
          });
        },
        readLeadAuthority(id, tx) {
          return tx ? loadLeadInTransaction(tx, id, { lock: true }) : loadLead(id, { commercial: false });
        },
        readLeadResponseHistory(id, { pipelineId, channelId, after, before }, requireViewer) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const member = await requireViewer(tx);
            const lead = await loadLeadInTransaction(tx, id, { canRead:row => canAccessLead(member, row), commercial:true, forMetrics:true });
            if (!lead) throw new RequestError(404, 'Lead indisponível para este acesso.');
            if (pipelineId && pipelineId !== 'all') {
              if (lead.hasPipelineTransfers) {
                throw new RequestError(409, 'O histórico deste contato precisa de atribuição por funil para aplicar esse filtro.');
              }
              if (lead.pipeline_id !== pipelineId) throw new RequestError(404, 'Lead indisponível para este acesso.');
            }
            if (lead.channel !== 'demo' || !isNativeContactSource(lead.created_source)) {
              throw new RequestError(409, 'O histórico deste contato precisa ser conciliado para calcular o indicador.');
            }
            if (channelId && channelId !== 'demo') throw new RequestError(404, 'Lead indisponível para este acesso.');
            const messages = await nativeTiming(tx, id, before);
            const sessions = await handling.list(tx,workspaceId,id,{after,before});
            return { messages, sessions:pipelineId && pipelineId!=='all' ? sessions.filter(row => row.pipeline_id===pipelineId) : sessions };
          });
        },
        readCommercialDashboard({ pipelineId, after, before }, member) {
          return withWorkspaceTransaction(reportPool, workspaceId, async tx => {
            const started = performance.now();
            const baselineCatalog = operationalCatalogs.get(workspaceId);
            const changes = await catalogs.readStageHistoryInTransaction(tx, workspaceId, baselineCatalog);
            const catalog = operationalPipelineCatalog(baselineCatalog, changes);
            const pipelines = catalog.pipelines.filter(row => row.active).map(row => ({ ...row, stages: stagePairs(stageDetails(catalog,row.id)) }));
            const defaultPipelineId = pipelines.find(row => row.isDefault).id;
            const selected = pipelineId || defaultPipelineId;
            if (selected !== 'all' && !pipelines.some(row => row.id === selected)) throw new RequestError(400, 'Funil não encontrado.');
            const snapshot = { pipelines, defaultPipelineId, stages:stagePairs(stageDetails(catalog,selected)),
              stageRows:stageDetails(catalog,selected), leads:[], messages:[], events:[], sessions:[], touches:[] };
            const budget = { rows: 10_000, bytes: 24 * 1024 * 1024 };
            const tooLarge = () => new RequestError(422, 'O volume excede o limite de cálculo deste relatório da prévia.');
            const canReadTraffic = hasPermission(member, 'tracking.view');
            const { rows: candidates } = await tx.query(`SELECT contact_id::text AS id FROM crm.inbox_contact_authority
              WHERE workspace_id=$1 ORDER BY contact_id LIMIT 501`, [workspaceId]);
            if (candidates.length > 500) throw tooLarge();
            for (const { id } of candidates) {
              if (performance.now() - started > 3800) throw tooLarge();
              const access = await authority.getInTransaction(tx, workspaceId, id);
              if (!canAccessLead(member, { assignedUserId:access?.assignedUserId })) continue;
              const placement = await display.readReportOrigin(tx, workspaceId, id);
              if (placement.created_source !== nativeDemoContactSource) {
                snapshot.excludedOtherContacts = true;
                continue;
              }
              const initial = await contactAddresses.link(tx, workspaceId, id, catalog);
              if (!initial || initial.pipelineChannelId !== 'demo' || Date.parse(placement.created_at) !== initial.createdAt) {
                throw new RequestError(409, 'A criação de um contato do relatório precisa ser conciliada.');
              }
              const transitions = await stageMoves.reportTransitions(tx, workspaceId, initial, catalog, budget);
              if (selected !== 'all' && transitions.some(({ from, to }) => from.pipelineId !== to.pipelineId)) {
                snapshot.excludedTransfers = true;
                continue;
              }
              const last = transitions.at(-1)?.to ?? initial;
              if (selected !== 'all' && selected !== last.pipelineId) continue;
              if (snapshot.leads.length >= 100) throw tooLarge();
              const contact = await repository.readContactInTransaction(tx, workspaceId, id, { maximumBytes: 65536 });
              const leadId = Number(id);
              if (!contact || contact.channel !== 'demo' || !Number.isSafeInteger(leadId)) {
                throw new RequestError(409, 'Um contato do relatório precisa ser conciliado.');
              }
              snapshot.leads.push({ id:leadId, name:contact.name, channel:contact.channel, ...placement,
                assigned_user_id:access.assignedUserId, assigned_user_name:access.assignedUserName,
                pipeline_id:last.pipelineId, stage:last.stageId, outcome:last.outcome, value:last.value });
              snapshot.events.push(...reportCommercialEvents(leadId,initial,transitions,placement.created_at));
              const history = await nativeTiming(tx, id, before, budget);
              snapshot.messages.push(...history.map(message => ({ ...message, lead_id:leadId, pipeline_id:last.pipelineId })));
              snapshot.sessions.push(...await handling.list(tx,workspaceId,id,{after,before},budget));
              if (canReadTraffic) snapshot.touches.push(...await attribution.reportSources(tx, workspaceId, id, budget));
            }
            if (performance.now() - started > 3800) throw tooLarge();
            return snapshot;
          }, { readOnlySnapshot:true });
        },
        leadAccessVersion: () => leadAccessVersion,
        assertLeadAccessVersion(version) {
          if (pendingLeadAssignments || version !== leadAccessVersion) {
            throw new RequestError(409, 'Os responsáveis foram alterados. Atualize o painel.');
          }
        },
        async captureContact(input, source, authorizeActor, traffic = null) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const actor = await authorizeActor(tx);
            if (traffic && !hasPermission(actor, 'tracking.manage')) {
              throw Object.assign(new RequestError(403, 'Seu acesso não permite registrar a origem do contato.'),
                { code: 'CONTACT_ORIGIN_DENIED' });
            }
            const existing = await contactAddresses.find(tx, workspaceId, input.channel, input.address);
            if (!existing) {
              const id = await createInboxContact(tx, actor, input, source, new Date(), { traffic });
              return { id: Number(id), status: 'criado' };
            }
            const visible = await loadLeadInTransaction(tx, existing, { canRead: lead => canAccessLead(actor, lead) });
            if (!visible) throw new RequestError(404, 'Contato indisponível para este acesso.');
            const contact = await repository.readContactInTransaction(tx, workspaceId, existing);
            if (contact?.channel !== input.channel || contact.address.trim().toLowerCase() !== input.address) {
              throw new Error('O endereço do contato diverge do índice.');
            }
            return { id: visible.id, status: 'existente' };
          });
        },
        async receiveDemoContact({ address, name, body, commandId }, authorizeActor) {
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const actor = await authorizeActor(tx);
            if(commandId) {
              const original=await authority.findInboundCommand(tx,workspaceId,commandId,actor.id,{address,name,body});
              if(original) {
                const lead=await loadLeadInTransaction(tx,original,{commercial:true,canRead:value=>canAccessLead(actor,value)});
                if(!lead)throw new RequestError(404,'Contato indisponível para este acesso.');
                return {actor,lead,contactId:Number(original),replayed:true};
              }
            }
            const candidate = await contactAddresses.find(tx, workspaceId, 'demo', address);
            let contactId = candidate;
            let first = !candidate;
            const receivedAt = new Date();
            const createdAt = receivedAt.toISOString();
            if (candidate) {
              const existing = await loadLeadInTransaction(tx, candidate, { lock: true, canRead: lead => canAccessLead(actor, lead) });
              if (!existing) throw new RequestError(404, 'Contato indisponível para este acesso.');
              const contact = await repository.readContactInTransaction(tx, workspaceId, candidate);
              if (contact?.address !== address) throw new Error('O endereço do contato diverge do índice.');
              if(workspaceId===workflowInbox?.workspaceId)first=(await tx.query(`SELECT 1 FROM crm.messages
                WHERE workspace_id=$1 AND contact_id=$2 AND direction='in' LIMIT 1`,[workspaceId,candidate])).rowCount===0;
            } else {
              contactId = await createInboxContact(tx, actor, { channel: 'demo', address, name }, nativeDemoContactSource, receivedAt);
            }
            const message = await repository.appendMessageInTransaction(tx, workspaceId, contactId, {
              createdAt, body, externalId: randomUUID(), direction: 'in',
              metadata: { account: 'demo', channelId: 'demo', receivedKind: nativeDemoContactSource }
            }, { nativeInbound: true });
            await authority.recordInboundInTransaction(tx, workspaceId, contactId, message.messageId, body, null,
              commandId ? {commandId,actorId:actor.id,address,name} : null);
            await applyInboxTrigger(tx,contactId,message.messageId,body,first);
            const lead = await loadLeadInTransaction(tx, contactId, { commercial: true, canRead: value => canAccessLead(actor, value) });
            return { actor, contactId: Number(contactId), lead };
          });
        },
        async editContact(id, { profile, label, assignment, stage, outcome, handoff, pipeline, traffic, opposition }, requireEditor, canRead) {
          let assignmentChanged = false;
          return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
            const editor = await requireEditor(tx);
            const lead = await loadLeadInTransaction(tx, id, { commercial:true, lock:opposition===true, canRead:candidate=>canRead(editor,candidate) });
            if (!lead) throw new RequestError(404, 'Lead indisponível para este acesso.');
            if (opposition === true) {
              await authority.recordOpposition(tx,workspaceId,id,editor.id);
              return { ...lead,optedOut:true };
            }
            if (traffic !== undefined) {
              if (!isNativeContactSource(lead.created_source)) {
                throw new RequestError(409, 'Concilie a origem legada antes de registrar outra interação.');
              }
              await attribution.append(tx,workspaceId,id,editor.id,traffic.commandId,traffic.fields);
              const projection = hasPermission(editor,'tracking.view') && await attribution.read(tx,workspaceId,id);
              return { ...lead, ...(projection && { attribution:projection }) };
            }
            if (handoff !== undefined) {
              if (lead.channel === 'email') throw new RequestError(409, 'Use o atendimento da caixa de e-mail para este contato.');
              const changedAt=Date.now();
              const active = await display.setHandoff(tx, workspaceId, id, editor.id, handoff, changedAt);
              if (lead.created_source===nativeDemoContactSource) {
                const at=new Date(changedAt).toISOString();
                if (!active) await handling.stop(tx,workspaceId,id,at);
                else if (lead.pipeline_id) await handling.start(tx,workspaceId,id,{ userId:editor.id,userName:editor.name||editor.email,
                  pipelineId:lead.pipeline_id },at);
              }
              return { ...lead, handoff:active, draft:null };
            }
            if (stage !== undefined || outcome !== undefined || pipeline !== undefined) {
              const moved=await changeCommercialPosition(tx,id,lead,{stage,outcome,pipeline},editor);
              return { ...lead, pipeline_id:moved.pipelineId, stage:moved.stageId, outcome:moved.outcome,
                lost_reason:moved.lostReason, value:moved.value, pipeline_pinned:moved.pinned,
                pipeline_routing_state:moved.routingState, routed_rule_id:moved.routedRuleId };
            }
            if (assignment !== undefined) {
              const target = assignment.userId;
              if (!hasPermission(editor, 'inbox.assign') && (target !== editor.id || !hasPermission(editor, 'inbox.reply'))) {
                throw new RequestError(403, 'Seu acesso permite apenas assumir a própria conversa.');
              }
              const member = target && await auth.workspaceUser(workspaceId, target, tx);
              if (target && !member) throw new RequestError(400, 'Escolha um atendente ativo desta empresa.');
              const changedAt=Date.now();
              const { assignedUserId, assignedUserName } = await authority.assignInTransaction(tx, workspaceId, id, editor.id, member, changedAt);
              if (assignedUserId !== lead.assigned_user_id) {
                assignmentChanged = true;
                pendingLeadAssignments += 1;
                if (lead.created_source===nativeDemoContactSource) {
                  const at=new Date(changedAt).toISOString();
                  await handling.stop(tx,workspaceId,id,at);
                  if (lead.handoff&&assignedUserId&&lead.pipeline_id) await handling.start(tx,workspaceId,id,
                    { userId:assignedUserId,userName:assignedUserName,pipelineId:lead.pipeline_id },at);
                }
              }
              return { ...lead, assigned_user_id: assignedUserId, assigned_user_name: assignedUserName };
            }
            if (label) {
              const labels = await display.editLabels(tx, workspaceId, id, editor.id, label);
              return { ...lead, labels };
            }
            try {
              const contact = await repository.updateInboxProfileInTransaction(tx, workspaceId, id, profile, editor.id);
              if (!contact) throw new RequestError(404, 'Lead indisponível para este acesso.');
              await canonicalEmails.stamp(tx,workspaceId,contact);
              return { ...lead, name: contact.name, email: contact.email };
            } catch (error) {
              if (error instanceof InvalidContactIdentifier) throw new RequestError(400, error.message);
              throw error;
            }
          }).finally(() => {
            if (assignmentChanged) {
              pendingLeadAssignments -= 1;
              leadAccessVersion += 1;
              archiveMailEpoch = randomUUID();
            }
          });
        },
        async savePipelineStages(pipelineId, input, requireEditor, { existingIdsOnly = false } = {}) {
          const id = pipelineId === undefined ? currentCatalog()?.pipelines.find(row => row.isDefault).id : pipelineId;
          const revisions = await catalogs.saveOperationalStages(workspaceId, baseline, id, input, { requireEditor, existingIdsOnly });
          stageHistories.set(workspaceId, revisions);
          const details = revisions.get(id).stages.map(({ id: stageId, name, position, outcome }) =>
            ({ id: stageId, name, position, outcome }));
          return { stages: stagePairs(details), stageDetails: details };
        },
        async readBoard({ pipelineId, canRead, includeHistory, includeActivity = true, checkAccess }) {
          const catalog = currentCatalog();
          const defaultPipelineId = catalog?.pipelines.find(row => row.isDefault).id ?? 'default';
          const selectedPipelineId = pipelineId || defaultPipelineId;
          if (selectedPipelineId !== defaultPipelineId && !catalog?.pipelines.some(row => row.id === selectedPipelineId)) {
            throw new RequestError(404, 'Funil não encontrado.');
          }
          const leads = [];
          const counts = new Map();
          let after = '0';
          for (;;) {
            await checkAccess();
            const page = await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
              const ids = await authority.listIdsInTransaction(tx, workspaceId, after);
              const visible = [];
              for (const id of ids) {
                const item = await loadLeadInTransaction(tx, id, { commercial: true, canRead, includeDisplay: includeActivity });
                if (!item) continue;
                const recent = includeActivity && item.channel !== 'email'
                  && await repository.latestMessageInTransaction(tx, workspaceId, id, { includeHistory });
                visible.push({ activity: recent?.createdAt ?? '', messageId: BigInt(recent?.id ?? 0),
                  lead: { ...item, channels: [], nativeLabels: [],
                  ...(recent && includeHistory && {
                    last_message: (recent.body || recent.metadata?.attachmentName || '').slice(0, 240).toWellFormed(),
                    last_activity: recent.createdAt
                  }) } });
              }
              return { ids, visible };
            });
            for (const item of page.visible) {
              leads.push(item);
              const pipeline = item.lead.pipeline_id ?? defaultPipelineId;
              counts.set(pipeline, (counts.get(pipeline) ?? 0) + 1);
            }
            if (!page.ids.length) break;
            after = page.ids.at(-1);
          }
          leads.sort((left, right) => {
            const activity = right.activity.localeCompare(left.activity);
            if (activity) return activity;
            if (left.messageId !== right.messageId) return left.messageId > right.messageId ? -1 : 1;
            return right.lead.id - left.lead.id;
          });
          return { stages: stagePairs(stageDetails(catalog, selectedPipelineId)), selectedPipelineId, defaultPipelineId, leads: leads.map(item => item.lead),
            pipelines: (catalog?.pipelines ?? []).filter(row => row.active).map(row => {
              const stages = stageDetails(catalog, row.id);
              return { ...row, stages: stagePairs(stages), stageDetails: stages, leadCount: counts.get(row.id) ?? 0 };
            }), nativeLabels: [], channels: [], defaultChannelId: null, canManageCatalog: false, canManageRouting: false, routingArchive: true };
        },
        durableMedia: Boolean(mediaStore), sending: new Set(), subscribers, publishUpdate,
        importLegacySchedule({ legacyScheduleId, upload, ...command }) {
          if (upload && !mediaStore) {
            throw Object.assign(new Error('Provisione o volume privado antes de importar mídia agendada.'), { code: 'DEMO_LEGACY_SCHEDULE_INVALID' });
          }
          return durable.importSchedule({ ...command, upload, assertCurrent() {},
            resolveDelivery: () => ({ account: 'demo', channelId: 'demo' }) }, legacyScheduleId);
        },
        async tickScheduled() {
          if (ticking) return;
          ticking = true;
          try {
            if (calendarValidationRelay) {
              try {
                const reconcile = await withWorkspaceTransaction(writerPool,workspaceId,tx=>calendarDispatch.reconcile(tx,workspaceId));
                if (await calendarDispatch.dispatch(workspaceId,authorizeCalendarPublication,calendarValidationRelay) || reconcile) publishUpdate();
              } catch {
                if(Date.now()-lastCalendarFailureAt>=60000){
                  lastCalendarFailureAt=Date.now();
                  console.error('Falha ao processar a publicação de agenda.');
                }
              }
            }
            if (dispatchWorkflowHttp) {
              try {
                const {uncertain} = await withWorkspaceTransaction(writerPool,workspaceId,tx=>workflowHttpOutbox.reconcile(tx,workspaceId));
                if (await dispatchWorkflowHttp(workspaceId,authorizeWorkflowHttp,workflowValidationRelay) || uncertain) publishUpdate();
              } catch {
                if (Date.now()-lastWorkflowHttpFailureAt>=60000) {
                  lastWorkflowHttpFailureAt=Date.now();
                  console.error('Falha ao processar a publicação de automação.');
                }
              }
            }
            if (await durable.dispatchScheduled()) publishUpdate();
            const campaignJob = await campaignDispatch.next(workspaceId);
            if (campaignJob && await durable.dispatchCampaign(campaignJob)) publishUpdate();
            try {
              if (await withWorkspaceTransaction(writerPool, workspaceId, tx =>
                whatsappInbound.projectNext(tx, workspaceId, projectInboundWhatsApp))) publishUpdate();
            } catch {
              console.error('Falha ao atualizar a conversa a partir de um recibo WhatsApp.');
            }
          }
          finally { ticking = false; }
        },
        team: () => auth.team(workspaceId),
        pool: { listChannels: () => [], defaultId: () => null, status() { throw new RequestError(404, 'Canal indisponível.'); } },
        whatsapp: { account: () => 'demo' },
        ...(whatsappDelivery && {
          resolveDurableDelivery(record, { channelId, attachment }, authorizeLead) {
            if (record.channel !== 'whatsapp') return this.deliveryFor(record, { channelId });
            if (attachment) throw new RequestError(409, 'O envio de WhatsApp aceita texto nesta validação.');
            return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
              const scoped = await loadLeadInTransaction(tx, record.id, { lock: true, includeDeliveryAddress: true,
                canRead: row => authorizeLead(tx, row) });
              if (!scoped) throw new RequestError(404, 'Lead indisponível para este acesso.');
              return whatsappDelivery.resolve(tx, scoped, channelId);
            });
          }
        }),
        deliveryFor(record, selection) {
          if (record?.channel !== 'demo' || (selection?.channelId && selection.channelId !== 'demo')) throw unavailable();
          return { channelId: 'demo', account: 'demo' };
        }
      };
    }
  };
}
