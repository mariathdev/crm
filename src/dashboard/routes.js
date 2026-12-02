import { enforceRoutePermissions } from '../auth/route-permissions.js';
import { dashboardQuery, createPostgresDashboardAnalysis } from '../db/commercial/dashboard.js';
import { hasPermission } from '../auth/permissions.js';
import { json } from '../http/utils.js';
import { renderDashboardPdf } from './pdf.js';

// Painel comercial e exportações em CSV e PDF. Devolve true quando a rota respondeu.
export async function handleDashboardRoutes({ method, path, params, analytics, runtime, currentMember, response, user, pool, auth }) {
    if(method==='GET'&&['/api/dashboard','/api/dashboard/export','/api/dashboard/export.pdf'].includes(path)){
      const filters=Object.fromEntries(params);
      let analysis=analytics,query=filters,validateAccess,dashboardTeam;
      if(runtime.readCommercialDashboard){
        const member=await currentMember();
        enforceRoutePermissions({user:member,path,method,params});
        query=dashboardQuery(member,filters);
        const {after,before}=analytics.prepareResponseTiming(query);
        const accessVersion=runtime.leadAccessVersion();
        runtime.assertLeadAccessVersion(accessVersion);
        const snapshot=await runtime.readCommercialDashboard({pipelineId:query.pipelineId,after,before},member);
        validateAccess=async()=>{
          await currentMember();
          runtime.assertLeadAccessVersion(accessVersion);
        };
        dashboardTeam=hasPermission(member,'dashboard.view_team')?await runtime.team():[member];
        analysis=createPostgresDashboardAnalysis({member,snapshot,team:dashboardTeam,userId:query.userId});
      }
      if(path==='/api/dashboard/export'){
        const csv=analysis.exportCsv(query);
        await validateAccess?.();
        response.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="follow-leadz-dashboard.csv"','Cache-Control':'no-store'});
        response.end(csv); return true;
      }
      const snapshot=analysis.dashboard(query);
      if(path==='/api/dashboard'){
        await validateAccess?.();
        json(response,200,snapshot); return true;
      }
      const readableChannel=['channels.view','channels.manage','inbox.view','inbox.reply'].some(cap=>hasPermission(user,cap));
      const channel=readableChannel?pool.listChannels({includeArchived:true}).find(item=>item.id===filters.channelId):null;
      const member=hasPermission(user,'dashboard.view_team')?(dashboardTeam??await runtime.team()).find(item=>item.id===filters.userId):{name:user.name||user.email};
      const bytes=await renderDashboardPdf(snapshot,{workspaceName:auth.getWorkspace(user.workspaceId)?.name||user.workspace?.name||'Follow Leadz CRM',filters:{...filters,channelName:channel?.name,userName:member?.name}});
      await validateAccess?.();
      response.writeHead(200,{'Content-Type':'application/pdf','Content-Length':bytes.length,'Content-Disposition':'attachment; filename="follow-leadz-dashboard.pdf"','Cache-Control':'no-store'});response.end(bytes); return true;
    }
  return false;
}
