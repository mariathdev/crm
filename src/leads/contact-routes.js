import { normalizeContact, adRanking, normalizeLeadTraffic, trafficKeys } from './tools.js';
import { RequestError, json, readJson, contactExportResponseLimit } from '../http/utils.js';
import { requireLeadAccess } from '../auth/scope.js';
import { canAccessLead, hasPermission } from '../auth/permissions.js';
import { enforceRoutePermissions } from '../auth/route-permissions.js';
import { exportInboxContacts } from '../db/inbox/contact-export.js';
import { canReadMailbox } from '../workspace/service-access.js';

// Importação, exportação e ranking de contatos. Devolve true quando a rota respondeu.
export async function handleContactRoutes({ runtime, user, path, method, params, request, response, currentMember }) {
  const { crm, publishUpdate } = runtime;
  if(path==='/api/contact-tools'&&method==='POST'){
    const {rows}=await readJson(request,2*1024*1024);
    const member=await currentMember();
    enforceRoutePermissions({user:member,path,method,params});
    if(!Array.isArray(rows)||!rows.length||rows.length>2000)throw new RequestError(400,'Selecione entre 1 e 2.000 contatos.');
    if (runtime.captureContact) {
      const results = [];
      const leadAccessVersion = runtime.leadAccessVersion();
      const source = rows.length === 1 ? 'postgres:manual' : 'postgres:import';
      const authorize = async tx => {
        const active = await currentMember(request, tx);
        enforceRoutePermissions({ user: active, path, method, params });
        return active;
      };
      for (const [index, row] of rows.entries()) {
        try {
          const input = normalizeContact(row, { strict: true });
          const origin = Object.fromEntries(trafficKeys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
          origin.landingUrl = row.landingUrl ?? row.landingurl;
          const traffic = normalizeLeadTraffic(origin, { canonical: true });
          const result = await runtime.captureContact(input, source, authorize, traffic);
          results.push(result);
          if (result.status === 'criado') publishUpdate();
        } catch (error) {
          if (![400, 404, 409, 413].includes(error.status) && error.code !== 'CONTACT_ORIGIN_DENIED') throw error;
          results.push({ linha: index + 1, erro: error.status === 404 ? 'Contato indisponível.' : error.message });
        }
      }
      await currentMember();
      runtime.assertLeadAccessVersion(leadAccessVersion);
      json(response, 200, { results }); return true;
    }
    const assignee={id:member.id,name:member.name||member.email};
    const results=rows.map((row,index)=>{
      try{
        const input=normalizeContact(row),existing=crm.findContact(input.channel,input.address);
        if(existing){requireLeadAccess(member,existing);return {id:existing.id,status:'existente'};}
        const lead=crm.captureLead({...input,source:rows.length===1?'manual':'import'});
        crm.assignLead(lead.id,assignee,{userId:assignee.id,userName:assignee.name,senderKind:'human'});
        return {id:lead.id,status:'criado'};
      }catch(error){if(!error.status)throw error;return {linha:index+1,erro:error.status===404?'Contato indisponível.':error.message};}
    });
    publishUpdate();json(response,200,{results}); return true;
  }
  if(path==='/api/contact-tools'&&method==='GET'){
    const selection = params.getAll('leadId');
    const leadId = selection.length === 1 && /^[1-9][0-9]{0,15}$/.test(selection[0]) ? Number(selection[0]) : undefined;
    if (selection.length && !Number.isSafeInteger(leadId)) throw new RequestError(400, 'Informe um contato válido para exportar.');
    if (leadId && !runtime.readContactHistoryPage) throw new RequestError(404, 'Contato indisponível para esta exportação.');
    if (runtime.readContactHistoryPage) {
      const member = await currentMember();
      const leadAccessVersion = runtime.leadAccessVersion();
      const includeEmail = Boolean(runtime.readContactEmailHistory && hasPermission(member, 'email.view'));
      const archiveMailVersion = includeEmail ? runtime.archiveMailVersion() : null;
      const includeTasks = leadId && runtime.readOperationalTasks
        && ['tasks.view','tasks.view_team','tasks.manage'].some(capability => hasPermission(member,capability));
      const calendarRead = leadId && ['calendar.view','calendar.view_team'].some(capability => hasPermission(member,capability));
      const includeAppointments = calendarRead && runtime.readCalendarArchive;
      const includeTranscripts = calendarRead && runtime.readMeetingArchive;
      const calendarVersion = includeAppointments || includeTranscripts ? runtime.calendarAccessVersion() : null;
      const checkAccess = async tx => {
        const viewer = await currentMember(request, tx);
        runtime.assertLeadAccessVersion(leadAccessVersion);
        if (includeEmail) runtime.assertArchiveMailVersion(archiveMailVersion);
        if (calendarVersion !== null) runtime.assertCalendarAccessVersion(calendarVersion);
        return viewer;
      };
      const exported = await exportInboxContacts({
        readLeads: remainingBytes => runtime.exportableContacts({ leadId, checkAccess, remainingBytes }),
        includeWhatsAppHistory: hasPermission(member, 'inbox.view'),
        readPage: (id, before, maximumBytes) => runtime.readContactHistoryPage(id, before, maximumBytes, checkAccess),
        readEmail: includeEmail ? (ids, bytes) => runtime.readContactEmailHistory(ids, bytes, checkAccess, leadId) : undefined,
        readTasks: includeTasks ? id => runtime.readOperationalTasks({ leadId:id }, checkAccess, { complete:true }) : undefined,
        readAppointments: includeAppointments ? id => runtime.readCalendarArchive({ leadId:id }, checkAccess, { complete:true }) : undefined,
        readTranscripts: includeTranscripts ? (id, bytes) => runtime.readMeetingArchive({ leadId:String(id) }, checkAccess,
          { complete:true, exportMaximumBytes:bytes, checkAccess }) : undefined,
        checkAccess
      });
      response.setHeader('Cache-Control','no-store');
      json(response, 200, exported, contactExportResponseLimit); return true;
    }
    const chat=hasPermission(user,'inbox.view'),mail=hasPermission(user,'email.view');
    const leads=crm.leads().filter(lead=>canAccessLead(user,lead)&&['whatsapp','email'].includes(lead.channel));
    const histories=new Map();
    let chatBytes=0;
    if(chat) for(const lead of leads){
      const history=await crm.chatHistory(lead.id);
      requireLeadAccess(await currentMember(),crm.get(lead.id));
      for(const message of history)chatBytes+=Buffer.byteLength(JSON.stringify(message));
      if(chatBytes>contactExportResponseLimit)throw new RequestError(422,'O histórico excede o limite de tamanho desta operação.');
      histories.set(lead.id,history);
    }
    const member=await currentMember();
    const accountIds=mail?runtime.emailService.listAccounts({includeArchived:true}).filter(account=>canReadMailbox(member,account)).map(account=>account.id):[];
    const rows=leads.map(({id})=>{
      const lead=requireLeadAccess(member,crm.get(id));
      const row={lead_id:lead.id,nome:lead.name,telefone:lead.address.endsWith('@s.whatsapp.net')?lead.address.split('@')[0]:'',
        email:lead.email||(lead.channel==='email'?lead.address:'')};
      if(chat||mail){
        const messages=(histories.get(lead.id)??[]).map(message=>({...message,canal:lead.channel}));
        const emails=mail?runtime.emailService.exportMessages(lead.id,accountIds):[];
        row.historico=messages.concat(emails).sort((a,b)=>Date.parse(a.data)-Date.parse(b.data));
      }
      return row;
    });
    json(response,200,{rows,includesHistory:chat||mail},contactExportResponseLimit); return true;
  }
  if(path==='/api/whatsapp-ad-ranking'&&method==='GET'){
    const snapshot=crm.analyticsSnapshot(),visible=new Set(snapshot.leads.filter(lead=>canAccessLead(user,lead)).map(lead=>lead.id));
    json(response,200,{rows:adRanking(snapshot,visible)}); return true;
  }
  return false;
}
