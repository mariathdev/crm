import { DatabaseSync } from 'node:sqlite';
import { createAttachments } from './crm/attachments.js';
import { createPipelines } from './crm/pipelines.js';
import { createStatements } from './crm/statements.js';
import { createEvents } from './crm/events.js';
import { createAutomation } from './crm/automation.js';
import { createLeads } from './crm/leads.js';
import { createContactsApi } from './crm/contacts.js';
import { createInbox } from './crm/inbox.js';
import { createLibrary } from './crm/library.js';
import { createAgenda } from './crm/agenda.js';
import { migrateSchema } from './crm/schema.js';
import { createTransaction } from './crm/transaction.js';

export function openCrm(filename, { externalAutomations = false, onInbound } = {}) {
  const db = new DatabaseSync(filename);
  migrateSchema(db);
  const { transaction, queueInbound } = createTransaction(db, onInbound);
  const { pipeline, defaultPipelineId, pipelineError, getPipeline, listPipelines, savePipelineStages, savePipeline, createPipeline, updatePipeline, archivePipeline, routingRules, saveRoutingRules, previewRouting, terminalStage } = createPipelines({ db, transaction });

  const { getAudio, addDetails, attachmentDetails, withAttachment, storeAttachment } = createAttachments({ db });
  const { getQuick, findSchedules, manualSchedule, nextSchedule, readConfig, readSession, stopSession, optedOut, priorIncoming, enqueue, updateSchedule, attachAudio, moveSchedules, get, labelsFor, byAddress, byAlias, addAlias, addLead, updateIdentity, addLabel, removeLabel, insert, insertConfirmed, mergeMessages, mergeLabels, moveAliases, removeMessages, removeLead, setWorkflow, setHandoff, setStage, clearDraft, boardRows, newest, older } = createStatements({ db });

  const { validTime, closeHandling, openHandling, addEvent } = createEvents({ db, get });
  const { autoConfig, cancelAutomation, enterNode, handleAutomation, enqueueFlow } = createAutomation({ readConfig, readSession, updateSchedule, stopSession, db, enqueue, optedOut, setHandoff });
  const { newLead, changedPipeline, moveLeadPipeline, updateLead, moveLead, handoffLead, setOutcomeValue, recordTouchValue, conversionEventsAfter, latestLeadEventId, channelsForLead, leadView, scopedAlias, storeAlias, messageIdentity, annotateMessage } = createLeads({ db, get, transaction, pipeline, pipelineError, getPipeline, previewRouting, terminalStage, addLead, validTime, addEvent, closeHandling, openHandling, setStage, setHandoff, cancelAutomation, labelsFor, byAddress, byAlias, addAlias });

  const { upsert, recordOutbound, restoreScheduleState } = createInbox({ db, get, pipeline, mergeMessages, mergeLabels, moveAliases, moveSchedules, optedOut, setWorkflow, removeMessages, removeLead, updateIdentity, byAddress, priorIncoming, insert, insertConfirmed, attachAudio, clearDraft, cancelAutomation, handleAutomation, newLead, addEvent, validTime, scopedAlias, storeAlias, messageIdentity, annotateMessage, recordTouchValue, handoffLead, moveLead, openHandling, storeAttachment, queueInbound, externalAutomations, onInbound });

  return {
    ...createContactsApi({ get, scopedAlias, leadView, boardRows, db, older, newest, withAttachment, transaction, upsert, byAddress, getPipeline, pipelineError, newLead, storeAlias, addEvent, validTime, recordTouchValue, listPipelines, defaultPipelineId, createPipeline, updatePipeline, archivePipeline, savePipelineStages, routingRules, saveRoutingRules, previewRouting, moveLeadPipeline, updateLead, moveLead, handoffLead, closeHandling, openHandling, setOutcomeValue, conversionEventsAfter, latestLeadEventId, channelsForLead, pipeline, removeLabel, addLabel, savePipeline, getAudio, attachmentDetails }),
    ...createLibrary({ db, getQuick, withAttachment, transaction, storeAttachment, upsert }),
    ...createAgenda({ db, transaction, enqueueFlow, readSession, updateSchedule, autoConfig, cancelAutomation, optedOut, findSchedules, withAttachment, storeAttachment, nextSchedule, manualSchedule, recordOutbound, enterNode, addDetails, restoreScheduleState }),
    close: () => db.close()
  };
}
