import { canAccessLead } from '../auth/permissions.js';
import { RequestError,json,readJson as readRequestJson } from '../http/utils.js';
import { serviceActor, requireServiceLead, visibleLinkedRecord, canReadMailbox, canReadCalendar, canEditCalendar, canReadTask, canEditTask } from './service-access.js';
import { handleCompanyServices } from './services/company.js';
import { handleMeetingServices } from './services/meetings.js';

export { tokenEquals, meetingSettings, writeDownload } from './services/shared.js';
import { unavailable, checkedObject } from './services/shared.js';
import { handleCalendarServices } from './services/calendar.js';
import { handleTaskServices } from './services/tasks.js';
import { handleEmailServices } from './services/email.js';
import { handlePipelineServices } from './services/pipelines.js';
export async function handleWorkspaceServices({runtime,user,path,method,params,request,response,port,readJson=readRequestJson,
 currentMember,requirePipelineEditor}){
 if(!/^\/api\/(?:pipelines(?:\/|$)|pipeline-routing(?:\/|$)|workspace-context$|email(?:\/|$)|tasks(?:\/|$)|task-alerts(?:\/|$)|calendars(?:\/|$)|calendar-events(?:\/|$)|meetings(?:\/|$)|meeting-settings(?:\/|$)|transcripts(?:\/|$)|company-profile$|company-files(?:\/|$))/.test(path))return false;
 const {crm,emailService:email,operations:ops}=runtime,actor=serviceActor(user),query=Object.fromEntries(params);
 const read=(max=128*1024)=>readJson(request,max).then(checkedObject);
 const lead=id=>requireServiceLead(runtime,user,id);
 const linked=record=>visibleLinkedRecord(runtime,user,record);
 const mailbox=id=>{const value=email.getAccount(id,{includeArchived:true});if(!canReadMailbox(user,value))unavailable();return value;};
 const calendar=(id,edit=false)=>{const value=ops.calendar(id);if(!(edit?canEditCalendar(user,value):canReadCalendar(user,value)))unavailable();return value;};
 const event=(id,edit=false)=>{const value=ops.event(id);calendar(value.calendarId,edit);if(!linked(value))unavailable();return value;};
 const task=(id,edit=false)=>{const value=ops.task(id);if(!(edit?canEditTask(user,value):canReadTask(user,value))||!linked(value))unavailable();return value;};
 const safePipeline=value=>({...value,leadCount:crm.leads().filter(row=>row.pipeline_id===value.id&&canAccessLead(user,row)).length});
 const pipelines=()=>crm.listPipelines().map(safePipeline);
 const respond=(value,status=200)=>{json(response,status,value);return true;};

  { const outcome = await handlePipelineServices({ runtime, path, method, read, currentMember, respond, requirePipelineEditor, request, params, user, crm, pipelines, safePipeline }); if (outcome) return outcome.value; }

  { const outcome = await handleEmailServices({ path, runtime, method, currentMember, request, params, respond, email, user, read, actor, mailbox, query, lead, crm, response }); if (outcome) return outcome.value; }

  { const outcome = await handleTaskServices({ path, runtime, method, query, currentMember, request, params, respond, read, lead, ops, actor, user, linked, crm, task }); if (outcome) return outcome.value; }

  { const outcome = await handleCalendarServices({ path, runtime, method, read, currentMember, request, params, respond, query, response, ops, actor, user, calendar, linked, lead, event }); if (outcome) return outcome.value; }

  { const outcome = await handleMeetingServices({ path, method, respond, runtime, user, port, read, ops, event, actor, query, currentMember, request, params, lead, linked }); if (outcome) return outcome.value; }

  { const outcome = await handleCompanyServices({ path, runtime, method, currentMember, request, params, respond, response, read, ops, actor }); if (outcome) return outcome.value; }
 throw new RequestError(404,'Operação não encontrada.');
}
