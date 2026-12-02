import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operationText } from '../../operations/validation.js';
import { hasPermission } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';
import { prepareWorkflowInput, visibleWorkflow } from '../../workflow/access.js';
import { conditionMatches, normalizeWorkflowTriggerText, simulateWorkflowGraph, validateGraph, validateWorkflowTrigger } from '../../workflow/index.js';
import { localWorkflowPlan } from '../../../web/workflow-local-plan.js';
import { admittedWorkflowHttpNode, checkedWorkflowHttpDestination } from '../workflow/http-outbox.js';
import { createRecordEncryption, withBatchRecordEncryption } from '../core/record-encryption.js';
import { postgresRecordId } from '../core/postgres.js';
import { readSavedReplyReferences } from './saved-replies.js';
import { createOperationWorkflowLocalWaits } from './workflow-local-waits.js';
import { isWorkflowInputEvidence, workflowInputCommandId } from '../workflow/input-validation-profile.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const expectedFields = ['name', 'graph', 'trigger', 'enabled', 'version'];
const triggerTypes = new Set(['first', 'keyword', 'webhook', 'manual']);
const simulationBudget = { maximumMessageChars: 16_000, maximumOutputBytes: 256 * 1024 };
const common = `d.id,r.revision::text,r.command_id AS "commandId",r.actor_user_id AS "actorId",r.retired,r.envelope_version AS version`;
const contents = `${common},r.key_id AS "keyId",r.nonce,r.tag,r.ciphertext`;
const summary = `${common},r.summary_key_id AS "keyId",r.summary_nonce AS nonce,r.summary_tag AS tag,r.summary_ciphertext AS ciphertext`;
const runColumns=`workflow_id AS id,workflow_revision::text AS revision,contact_id::text AS "leadId",
  actor_user_id AS "actorId",command_id AS "commandId",envelope_version AS version,label_revision::text AS "labelRevision",
  stage_step AS "stageStep",stage_revision::text AS "stageRevision",wait_command_id AS "waitCommandId",
  message_id::text AS "messageId",inbound_message_id::text AS "inboundMessageId",webhook_wait AS "webhookWait",publication_id AS "publicationId",key_id AS "keyId",nonce,tag,ciphertext`;
const joined = `FROM crm.operation_workflow_drafts d JOIN crm.operation_workflow_draft_revisions r
  ON r.workspace_id=d.workspace_id AND r.workflow_id=d.id`;
const current = `${joined} AND r.revision=d.current_revision`;
const unavailable = () => new RequestError(404, 'Rascunho de automação indisponível para este acesso.');
const conflict = () => new RequestError(409, 'Esta chave já pertence a outra operação de automação.');
const invalid = () => Object.assign(new Error('A revisão da automação diverge dos dados autenticados.'), { code: 'WORKFLOW_DRAFT_INVALID' });

function context(workspaceId, row, purpose) {
  const { id, revision, commandId, actorId, retired } = row;
  return { workspaceId, purpose, recordId: JSON.stringify([id, revision, commandId, actorId, retired]) };
}

function validateCommand({ id, input, commandId, retire }) {
  if (id && !uuid.test(id)) throw unavailable();
  if (!uuid.test(commandId ?? '')) throw new RequestError(400, 'Informe uma chave válida para a operação de automação.');
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(field => !expectedFields.includes(field) || (retire && field !== 'version'))) {
    throw new RequestError(400, 'Confira os campos da automação.');
  }
  if (input.enabled !== undefined && input.enabled !== false) {
    throw new RequestError(409, 'Os gatilhos permanecem pausados durante a validação.');
  }
  if (id && !(Number.isSafeInteger(input.version) && input.version > 0
    || typeof input.version === 'string' && /^[1-9][0-9]{0,18}$/.test(input.version))) {
    throw new RequestError(400, 'Informe a versão atual da automação.');
  }
  if (!id && (input.version !== undefined || retire)) throw new RequestError(400, 'Confira a operação de automação.');
}

function normalizeDraft(member, input, previous) {
  const prepared = prepareWorkflowInput(member, input, previous);
  const name = operationText(prepared.name, 100, 'Nome', previous?.name ?? '');
  if (!name || !name.isWellFormed() || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new RequestError(400, 'Informe o nome da automação.');
  }
  return { name, trigger: validateWorkflowTrigger(prepared.trigger ?? previous?.trigger),
    graph: validateGraph(prepared.graph === undefined ? previous?.graph : prepared.graph, { strict: false }) };
}

function normalizeSimulation(input) {
  const { message, answers, lead, fields, graph } = input;
  const keys = ['message', 'answers', 'lead', 'fields', 'graph'];
  const leadKeys = ['name', 'address', 'stage', 'pipeline_id', 'labels'];
  const string = (value, maximum) => typeof value === 'string' && value.length <= maximum && value.isWellFormed();
  if (Object.keys(input).some(key => !keys.includes(key)) || (message !== undefined && !string(message, 4000))
    || (answers !== undefined && (!Array.isArray(answers) || answers.length > 100 || answers.some(answer => !string(answer, 4000))))) {
    throw new RequestError(400, 'Confira os dados do contato usado na prévia.');
  }
  if (lead !== undefined) {
    if (!lead || Array.isArray(lead) || typeof lead !== 'object') {
      throw new RequestError(400, 'Informe um contato válido para a prévia.');
    }
    const { labels, ...profile } = lead;
    if (Object.keys(profile).some(key => !leadKeys.includes(key) || !string(profile[key], 120))
      || (labels !== undefined && (!Array.isArray(labels) || labels.length > 20 || labels.some(label => !string(label, 120))))) {
      throw new RequestError(400, 'Confira os campos e as etiquetas do contato usado na prévia.');
    }
  }
  return { message, answers, lead, fields, graph };
}

function decodeDetails(value) {
  const { createdAt, updatedAt, name, graph, trigger, fingerprint } = value;
  if (Object.keys(value).length !== 6 || !name || typeof name !== 'string' || name.length > 100 || !name.isWellFormed()
    || !/^[0-9a-f]{64}$/.test(fingerprint ?? '') || !Number.isFinite(Date.parse(createdAt)) || !Number.isFinite(Date.parse(updatedAt))
    || !isDeepStrictEqual(validateGraph(graph, { strict: false }), graph)
    || !isDeepStrictEqual(validateWorkflowTrigger(trigger), trigger)) throw invalid();
  return { name, graph, trigger, createdAt, updatedAt };
}

function draftView(row, fields) {
  const revision = Number(row.revision);
  return { ...fields, id: row.id, enabled: false, nativeDraft: true, retired: row.retired,
    version: Number.isSafeInteger(revision) ? revision : row.revision };
}

function localRunContext(workspaceId, { commandId, id, revision, leadId, actorId, labelRevision, stageStep, stageRevision, waitCommandId, messageId, publicationId, inboundMessageId, webhookWait }) {
  return { workspaceId, purpose: 'operation-workflow-local-run',
    recordId: JSON.stringify([commandId, id, revision, leadId, actorId, labelRevision, ...(stageStep ? [stageRevision] : []),
      ...(waitCommandId ? [{waitCommandId}] : []), ...(messageId ? [{messageId}] : []), ...(publicationId ? [{publicationId}] : []), ...(inboundMessageId ? [{inboundMessageId}] : []), ...(webhookWait ? [{webhookWait}] : [])]) };
}

function requireLocalEffects(member, { tags, stage, message }) {
  if (tags && !hasPermission(member, 'tags.manage')) throw new RequestError(403,'Seu acesso não permite aplicar etiquetas por automação.');
  if (stage && !hasPermission(member, 'leads.edit')) throw new RequestError(403,'Seu acesso não permite mover a etapa por automação.');
  if (message && (!hasPermission(member, 'inbox.view') || !hasPermission(member, 'inbox.reply'))) {
    throw new RequestError(403, 'Seu acesso não permite registrar mensagens por automação.');
  }
}
const waitResult=wait=>({commandId:wait.commandId,waiting:true,dueAt:new Date(Number(wait.dueAt)).toISOString(),
  ...(wait.restoredHold && {paused:true, restoreGeneration:wait.generation})});

function waitCoversEffects(wait, { tags, stage, message }) {
  if (wait.branching) return (!tags || wait.tags) && (!stage || wait.stage) && (!message || wait.message);
  return wait.tags === tags && wait.stage === stage && wait.message === message;
}

function requireWorkflowHttp(member) {
  if (!hasPermission(member,'automations.manage') || !hasPermission(member,'integrations.manage')) throw new RequestError(403,'Seu acesso não permite publicar efeitos de integração.');
}

export function createOperationWorkflowDrafts(keyProvider,httpOutbox) {
  const encryption = createRecordEncryption(keyProvider);
  const waits = createOperationWorkflowLocalWaits(keyProvider);
  const open = (workspaceId, row) => encryption.open(context(workspaceId, row, 'operation-workflow-draft'), row);
  async function openRun(records, workspaceId, row) {
    const { webhook, inbound, ...result } = await records.open(localRunContext(workspaceId, row), row);
    if (webhook === undefined ? row.webhookWait : (!isWorkflowInputEvidence(workspaceId,row.commandId,webhook)
      || Boolean(row.waitCommandId)!==row.webhookWait || row.publicationId)) throw invalid();
    if (row.inboundMessageId ? (!inbound || Object.keys(inbound).length!==2 || !['first','keyword'].includes(inbound.type)
      || inbound.messageId!==row.inboundMessageId || webhook
      || workflowInputCommandId(workspaceId,'inbox:'+row.id,row.inboundMessageId)!==row.commandId) : inbound!==undefined) throw invalid();
    return { webhook,inbound,result };
  }
  const read = async (tx, workspaceId, id) => (await tx.query(`SELECT ${contents} ${current}
    WHERE d.workspace_id=$1 AND d.id=$2`, [workspaceId, id])).rows[0];

  function selectedValidationTarget(workspaceId,member,row,draft,selectPublication) {
    if (!selectPublication || !hasPermission(member,'automations.manage') || !hasPermission(member,'integrations.manage') ||
      row.retired || draft.trigger.type!=='manual') return null;
    const step=admittedWorkflowHttpNode(draft.graph);
    if (!step) return null;
    const selected=selectPublication(Object.freeze({ workspaceId,workflowId:row.id,revision:row.revision,
      actorId:member.id,url:step.url,signal:step.signal }));
    return selected ? checkedWorkflowHttpDestination(selected) : null;
  }

  function present(workspaceId, member, row, draft, selectPublication) {
    const validationHttp=selectedValidationTarget(workspaceId,member,row,draft,selectPublication);
    return visibleWorkflow(member, draftView(row, { ...draft, ...(validationHttp && {validationHttp:true}) }));
  }

  async function decode(workspaceId, member, row, selectPublication) {
    return present(workspaceId,member,row,decodeDetails(await open(workspaceId,row)),selectPublication);
  }

  async function recordHttpRun(tx,workspaceId,member,requested,step,selectPublication,reauthorizePublication) {
    requireWorkflowHttp(member);
    const selected=selectPublication(Object.freeze({workspaceId,workflowId:requested.id,revision:requested.revision,
      actorId:requested.actorId,url:step.url,signal:step.signal}));
    if(!selected)throw new RequestError(409,'O destino desta automação está indisponível.');
    const target=checkedWorkflowHttpDestination(selected);
    const publicationId=requested.commandId;
    const row={...requested,publicationId,labelRevision:null,stageStep:false};
    const result={publicationPending:true,queuedAt:new Date().toISOString()};
    const sealed=await encryption.seal(localRunContext(workspaceId,row),result);
    await tx.query(`INSERT INTO crm.operation_workflow_local_runs
      (workspace_id,command_id,workflow_id,workflow_revision,contact_id,actor_user_id,
       envelope_version,key_id,nonce,tag,ciphertext,publication_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$2)`,
    [workspaceId,publicationId,requested.id,requested.revision,requested.leadId,member.id,
      sealed.version,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext]);
    await httpOutbox.enqueue(tx,workspaceId,requested,target);
    requireWorkflowHttp(await reauthorizePublication());
    return {commandId:publicationId,...result};
  }

  return {
    async selectCurrentHttpTarget(tx,workspaceId,intent,member,selectPublication) {
      if (member?.id!==intent.actorId || !hasPermission(member,'automations.manage') ||
        !hasPermission(member,'integrations.manage')) return null;
      const row=await read(tx,workspaceId,intent.workflowId);
      if (!row || row.retired || row.revision!==intent.revision) return null;
      return selectedValidationTarget(workspaceId,member,row,decodeDetails(await open(workspaceId,row)),selectPublication);
    },
    readHttpStatusInTransaction(tx,workspaceId,member,{id,leadId,version}) {
      requireWorkflowHttp(member);
      return httpOutbox.readLatest(tx,workspaceId,{id,leadId:postgresRecordId(leadId),revision:String(version),actorId:member.id});
    },
    async verifyRestoredRuns(tx,workspaceId) {
      await waits.verifyRestored(tx,workspaceId);
      return withBatchRecordEncryption(keyProvider,async records=>{
        let after=null;
        for(;;){
          const {rows}=await tx.query(`SELECT ${runColumns},(run.publication_id IS NULL OR EXISTS(
            SELECT 1 FROM crm.workflow_http_outbox intent WHERE intent.workspace_id=run.workspace_id AND intent.id=run.publication_id
              AND intent.workflow_id=run.workflow_id AND intent.workflow_revision=run.workflow_revision
              AND intent.contact_id=run.contact_id AND intent.actor_id=run.actor_user_id)) AS "publicationPresent"
            FROM crm.operation_workflow_local_runs run WHERE workspace_id=$1 AND ($2::uuid IS NULL OR command_id>$2)
            ORDER BY command_id LIMIT 64`,[workspaceId,after]);
          for(const row of rows){
            if(!row.publicationPresent)throw invalid();
            const {inbound,webhook}=await openRun(records,workspaceId,row);
            if(row.waitCommandId){
              const wait=await waits.read(tx,workspaceId,row.waitCommandId);
              if(wait?.state!=='applied' || !isDeepStrictEqual(wait.inbound,inbound)
                || !isDeepStrictEqual(wait.webhook,webhook))throw invalid();
            }
          }
          if(rows.length<64)return;
          after=rows.at(-1).commandId;
        }
      });
    },
    async selectInboxTrigger(tx, workspaceId, member, { first,body }, flows) {
      if (!hasPermission(member,'automations.manage')) return null;
      const incoming=normalizeWorkflowTriggerText(body);
      for (const flow of flows) {
        if (flow.type==='first' && !first) continue;
        const row=await read(tx,workspaceId,flow.id);
        if (!row || row.retired || row.revision!==String(flow.version)) continue;
        const {trigger}=decodeDetails(await open(workspaceId,row));
        if (trigger.type!==flow.type) continue;
        if (trigger.type==='first' || normalizeWorkflowTriggerText(trigger.keyword)===incoming) return flow;
      }
      return null;
    },
    async readInTransaction(tx, workspaceId, member, id, selectPublication) {
      const row = await read(tx, workspaceId, id);
      return row && !row.retired ? decode(workspaceId, member, row, selectPublication) : null;
    },
    async simulateInTransaction(tx, workspaceId, member, id, input) {
      if (!hasPermission(member, 'automations.manage')) throw new RequestError(403, 'Seu acesso não permite simular automações.');
      const row = await read(tx, workspaceId, id);
      if (!row || row.retired) throw unavailable();
      const draft = decodeDetails(await open(workspaceId, row));
      const inputs = prepareWorkflowInput(member, normalizeSimulation(input), draft);
      const nodes = (inputs.graph ?? draft.graph)?.nodes;
      const references = Array.isArray(nodes) ? [...new Set(nodes.slice(0, 100)
        .map(node => node?.quickId).filter(value => typeof value === 'string' || typeof value === 'number')
        .map(Number).filter(value => Number.isSafeInteger(value) && value > 0))] : [];
      const replies = await readSavedReplyReferences(tx, keyProvider, workspaceId, references);
      return simulateWorkflowGraph(draft.graph, inputs, id => replies.get(id), simulationBudget);
    },
    latestLocalWaitCommand(tx,workspaceId,actor,{id,version,leadId,waitSource}) {
      return waits.latestCommand(tx,workspaceId,{id,revision:String(version),leadId:postgresRecordId(leadId),actorId:actor.id,waitSource});
    },
    readLocalWait: waits.read,
    async resumeRestoredWaitInTransaction(tx, workspaceId, member, { id, leadId, version, commandId, restoreGeneration }, authorizeSource) {
      if (!hasPermission(member, 'automations.manage')) throw new RequestError(403, 'Seu acesso não permite executar automações.');
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-workflow-local-run', workspaceId, commandId])]);
      const wait = await waits.read(tx, workspaceId, commandId);
      if (!wait || wait.id !== id || wait.leadId !== postgresRecordId(leadId) || wait.actorId !== member.id
        || Boolean(wait.inbound || wait.webhook)!==Boolean(authorizeSource)) throw unavailable();
      if (authorizeSource && !await authorizeSource(wait)) throw unavailable();
      if (wait.revision !== version) throw new RequestError(409, 'A revisão desta espera mudou. Confira o histórico.');
      requireLocalEffects(member, wait);
      await tx.query('SELECT 1 FROM crm.operation_workflow_drafts WHERE workspace_id=$1 AND id=$2 FOR SHARE', [workspaceId,id]);
      const row = await read(tx, workspaceId, id);
      if (!row || row.retired) throw unavailable();
      if (row.revision !== wait.revision) throw new RequestError(409, 'A automação mudou. Revise o rascunho antes de iniciar outra execução.');
      const triggerType=wait.webhook ? 'webhook' : wait.inbound?.type;
      if(triggerType && decodeDetails(await open(workspaceId,row)).trigger.type!==triggerType)throw unavailable();
      return waits.confirmResume(tx, workspaceId, wait, restoreGeneration);
    },
    async runLocalInTransaction(tx, workspaceId, member, { id, leadId, version, commandId }, { lead, editLabels, moveStage, recordMessage, selectPublication, reauthorizePublication },
      {pending=null,replayOnly=false,webhook,inbound}={}) {
      if (!hasPermission(member, 'automations.manage')) throw new RequestError(403, 'Seu acesso não permite executar automações.');
      const requested = { id, revision: String(version), leadId: postgresRecordId(leadId), commandId, actorId: member.id };
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-workflow-local-run', workspaceId, commandId])]);
      const readCurrentDraft = async () => {
        await tx.query('SELECT 1 FROM crm.operation_workflow_drafts WHERE workspace_id=$1 AND id=$2 FOR SHARE', [workspaceId, id]);
        const row = await read(tx, workspaceId, id);
        if (!row || row.retired) throw unavailable();
        if (row.revision !== requested.revision) throw new RequestError(409, 'A automação mudou. Reabra o rascunho.');
        return decodeDetails(await open(workspaceId, row));
      };
      const trigger=webhook ? 'webhook' : inbound?.type??'manual';
      const inputDraft=(webhook||inbound) && await readCurrentDraft();
      if (inputDraft && inputDraft.trigger.type!==trigger) throw unavailable();
      const { rows: [saved] } = await tx.query(`SELECT ${runColumns}
        FROM crm.operation_workflow_local_runs WHERE workspace_id=$1 AND command_id=$2`,[workspaceId,commandId]);
      if (saved) {
        if (Object.keys(requested).some(key => saved[key] !== requested[key])) throw conflict();
        requireLocalEffects(member,{tags:saved.labelRevision!==null,stage:saved.stageStep,message:saved.messageId!==null});
        if(saved.publicationId){
          requireWorkflowHttp(member);
          await httpOutbox.verify(tx,workspaceId,saved);
          requireWorkflowHttp(await reauthorizePublication());
        }
        const receipt = await openRun(encryption,workspaceId,saved);
        if (!isDeepStrictEqual(receipt.webhook,webhook) || !isDeepStrictEqual(receipt.inbound,inbound)) throw conflict();
        if(saved.waitCommandId){
          const evidence=await waits.read(tx,workspaceId,saved.waitCommandId);
          if(evidence?.state!=='applied'||Object.keys(requested).some(key=>evidence[key]!==requested[key])
            ||!isDeepStrictEqual(evidence.inbound,receipt.inbound)||!isDeepStrictEqual(evidence.webhook,receipt.webhook)
            ||!waitCoversEffects(evidence,{tags:saved.labelRevision!==null,stage:saved.stageStep,message:saved.messageId!==null}))throw invalid();
        }
        return { commandId, ...receipt.result };
      }
      const waiting=pending??await waits.read(tx,workspaceId,commandId);
      if(waiting){
        if(Object.keys(requested).some(key=>waiting[key]!==requested[key]))throw conflict();
        if(!isDeepStrictEqual(waiting.webhook,webhook)||!isDeepStrictEqual(waiting.inbound,inbound))throw conflict();
        if(!pending)requireLocalEffects(member,waiting);
        if(waiting.state==='blocked'&&!pending)return {commandId,blocked:true,completedAt:new Date(Number(waiting.closedAt)).toISOString()};
        if(waiting.state!=='pending')throw invalid();
        if(!pending)return waitResult(waiting);
      }
      if(replayOnly)return null;
      const draft = inputDraft || await readCurrentDraft();
      const plan = draft.trigger.type === trigger ? localWorkflowPlan(draft.graph) : null;
      if(!plan && httpOutbox && selectPublication && draft.trigger.type==='manual'){
        const http=admittedWorkflowHttpNode(draft.graph);
        if(http && !pending){
          validateGraph(draft.graph);
          if (lead.optedOut || lead.handoff) throw new RequestError(409, 'A conversa está com o envio por automação pausado.');
          return recordHttpRun(tx,workspaceId,member,requested,http,selectPublication,reauthorizePublication);
        }
      }
      if (!plan) throw new RequestError(409,
        'Use a espera e a condição no início, com até dez etiquetas, uma etapa e uma mensagem de texto por caminho.');
      validateGraph(draft.graph);
      if (!plan.fieldsComplete) throw new RequestError(400, 'Confira os campos dos blocos do fluxo.');
      const { condition, delay, paths } = plan;
      const queueRights = { tags: paths.some(path => path.tags), stage: paths.some(path => path.stage),
        message: paths.some(path => path.message) };
      if(delay!==null&&!pending){
        if (webhook && (lead.optedOut || lead.handoff)) {
          throw new RequestError(409, 'A conversa está indisponível para o efeito da automação.');
        }
        requireLocalEffects(member,queueRights);
        const wait=await waits.enqueue(tx,workspaceId,requested,{...queueRights,branching:Boolean(condition),seconds:delay,inbound,webhook},Date.now());
        return waitResult(wait);
      }
      if(pending&&(delay===null||pending.branching!==Boolean(condition)||pending.tags!==queueRights.tags||pending.stage!==queueRights.stage
        ||pending.message!==queueRights.message
        ||Number(pending.dueAt)-Number(pending.queuedAt)!==delay*1000))throw invalid();
      const { steps, tagSteps, tags, stage: stageStep, message } = paths[condition && !conditionMatches(condition, lead, {}) ? 1 : 0];
      requireLocalEffects(member,{tags,stage:stageStep,message});
      let tagIndex=0,stageRevision=null,messageId=null;
      for (const step of steps) {
        if(step.type==='stage')stageRevision=await moveStage(step,commandId);
        else if(step.type==='message'){
          let body=step.body;
          if(step.quickId){
            const references=await readSavedReplyReferences(tx,keyProvider,workspaceId,[step.quickId]);
            const saved=references.get(step.quickId);
            if(!saved||saved.audio_id||saved.attachment){
              throw new RequestError(409,'Escolha uma mensagem salva ativa que contenha somente texto.');
            }
            body ||= saved.body;
          }
          messageId=await recordMessage({...step,body},commandId);
        }
        else await editLabels({action:step.action,value:step.label},{commandId,recordUnchanged:++tagIndex===tagSteps});
      }
      const label = tagSteps>0 && (await tx.query(`
        SELECT max(revision)::text AS "labelRevision" FROM crm.inbox_contact_label_history
        WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, requested.leadId])).rows[0];
      const labelRevision=label?.labelRevision??null;
      if ((tagSteps>0 && labelRevision===null) || (stageStep && stageRevision===undefined) || (message && !messageId)) throw invalid();
      const result = { tagSteps, completedAt: new Date().toISOString(), ...(stageStep && {stageChanged:stageRevision!==null}),
        ...(messageId && {messageId:Number(messageId)}) };
      const waitCommandId=pending ? commandId : null;
      const webhookWait=Boolean(pending && webhook);
      const sealed = await encryption.seal(localRunContext(workspaceId,
        { ...requested, labelRevision, stageStep, stageRevision,waitCommandId,messageId,inboundMessageId:inbound?.messageId,webhookWait }),
        { ...result, ...(webhook && {webhook}), ...(inbound && {inbound}) });
      await tx.query(`INSERT INTO crm.operation_workflow_local_runs
        (workspace_id,command_id,workflow_id,workflow_revision,contact_id,label_revision,actor_user_id,envelope_version,key_id,nonce,tag,ciphertext,
          stage_step,stage_revision,wait_command_id,message_id,inbound_message_id,webhook_wait)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`, [workspaceId, commandId, id, requested.revision,
        requested.leadId, labelRevision, member.id, sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext,
        stageStep,stageRevision,waitCommandId,messageId,inbound?.messageId??null,webhookWait]);
      return { commandId, ...result };
    },
    async processLocalWaitInTransaction(tx,workspaceId,run) {
      const now=Date.now();
      const reserved=await waits.claim(tx,workspaceId,now);
      if(!reserved)return null;
      let pending,decision;
      await tx.query('SAVEPOINT workflow_wait_effects');
      try {
        pending=await waits.open(workspaceId,reserved);
        await waits.assertResume(tx,workspaceId,pending);
        await run({id:pending.id,leadId:Number(pending.leadId),version:pending.revision,commandId:pending.commandId},
          pending.actorId,{pending,inbound:pending.inbound,webhook:pending.webhook});
        await waits.resolve(tx,workspaceId,pending,'applied',Math.max(now,Date.now()));
        await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
        decision='applied';
      } catch(error) {
        await tx.query('ROLLBACK TO SAVEPOINT workflow_wait_effects');
        if(pending&&[400,403,404,409].includes(error?.status)){
          try {
            await waits.resolve(tx,workspaceId,pending,'blocked',Math.max(now,Date.now()));
            decision='blocked';
          } catch {
            await tx.query('ROLLBACK TO SAVEPOINT workflow_wait_effects');
          }
        }
        if(!decision){
          await waits.defer(tx,workspaceId,reserved,Math.max(now,Date.now()));
          decision='retry';
        }
      }
      await tx.query('RELEASE SAVEPOINT workflow_wait_effects');
      return decision;
    },
    async listInTransaction(tx, workspaceId, after = null) {
      const size = 50;
      const { rows } = await tx.query(`SELECT ${summary} ${current}
        WHERE d.workspace_id=$1 AND ($2::uuid IS NULL OR d.id>$2) AND NOT r.retired ORDER BY d.id LIMIT $3`,
      [workspaceId, after, size + 1]);
      const page = rows.slice(0, size);
      const flows = [];
      for (const row of page) {
        const { name, trigger, nodeCount } = await encryption.open(context(workspaceId, row, 'operation-workflow-draft-summary'), row);
        if (typeof name !== 'string' || !name || name.length > 100 || !triggerTypes.has(trigger)
          || !Number.isInteger(nodeCount) || nodeCount < 0 || nodeCount > 100) throw invalid();
        flows.push(draftView(row, { name, trigger: { type: trigger }, nodeCount }));
      }
      return { flows, nextAfter: rows.length > size ? page.at(-1).id : null };
    },
    async mutateInTransaction(tx, workspaceId, member, { id = null, input, commandId, retire = false }, selectPublication) {
      if (!hasPermission(member, 'automations.manage')) throw new RequestError(403, 'Seu acesso não permite editar automações.');
      validateCommand({ id, input, commandId, retire });
      const fingerprint = createHash('sha256').update(JSON.stringify([id, member.id, retire,
        expectedFields.map(field => [field, Object.hasOwn(input, field), input[field] ?? null])])).digest('hex');
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-workflow-draft-command', workspaceId, commandId])]);
      const { rows: [receipt] } = await tx.query(`SELECT ${contents} ${joined} WHERE d.workspace_id=$1 AND r.command_id=$2`,
        [workspaceId, commandId]);
      if (receipt) {
        if (receipt.actorId !== member.id || (await open(workspaceId, receipt)).fingerprint !== fingerprint) throw conflict();
        const head = await read(tx, workspaceId, receipt.id);
        if (!head || (head.retired && !retire)) throw unavailable();
        return decode(workspaceId, member, receipt, selectPublication);
      }
      if (id) await tx.query('SELECT 1 FROM crm.operation_workflow_drafts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId, id]);
      const row = id ? await read(tx, workspaceId, id) : null;
      if (id && (!row || row.retired)) throw unavailable();
      if (row && row.revision !== String(input.version)) throw new RequestError(409, 'A automação mudou. Reabra o rascunho.');
      const before = row ? decodeDetails(await open(workspaceId, row)) : null;
      const draft = retire ? { name: before.name, graph: before.graph, trigger: before.trigger } : normalizeDraft(member, input, before);
      const updatedAt = new Date().toISOString();
      const data = { ...draft, createdAt: before?.createdAt ?? updatedAt, updatedAt, fingerprint };
      const revision = String(BigInt(row?.revision ?? '0') + 1n);
      const saved = { id: id ?? randomUUID(), revision, commandId, actorId: member.id, retired: retire };
      const sealed = await encryption.seal(context(workspaceId, saved, 'operation-workflow-draft'), data);
      const card = await encryption.seal(context(workspaceId, saved, 'operation-workflow-draft-summary'),
        { name: draft.name, trigger: draft.trigger.type, nodeCount: draft.graph?.nodes.length ?? 0 });
      if (!row) await tx.query('INSERT INTO crm.operation_workflow_drafts (workspace_id,id,current_revision) VALUES ($1,$2,$3)',
        [workspaceId, saved.id, revision]);
      await tx.query(`INSERT INTO crm.operation_workflow_draft_revisions
        (workspace_id,workflow_id,revision,command_id,actor_user_id,retired,envelope_version,key_id,nonce,tag,ciphertext,
          summary_key_id,summary_nonce,summary_tag,summary_ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [workspaceId, saved.id, revision, commandId, member.id, retire, sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext,
        card.keyId, card.nonce, card.tag, card.ciphertext]);
      if (row) await tx.query('UPDATE crm.operation_workflow_drafts SET current_revision=$3 WHERE workspace_id=$1 AND id=$2',
        [workspaceId, saved.id, revision]);
      return present(workspaceId,member,saved,decodeDetails(data),selectPublication);
    }
  };
}
