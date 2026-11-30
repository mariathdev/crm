import { canAccessLead, hasPermission } from './permissions.js';
import { createAnalytics } from './analytics.js';
import { RequestError } from './server-utils.js';

export function requireLeadAccess(user, lead) {
  if (!canAccessLead(user, lead)) throw new RequestError(404, 'Lead indisponível para este acesso.');
  return lead;
}

export function visibleLead(user, lead) {
  const result = { ...lead };
  if (!hasPermission(user, 'inbox.view')) {
    delete result.last_message; delete result.draft; delete result.last_activity;
  }
  if (!hasPermission(user, 'tracking.view')) {
    delete result.attribution; delete result.routed_rule_id;
  }
  return result;
}

/** Build aggregates from authorized records, before counts, exports or rankings. */
export function scopedAnalytics(runtime, user) {
  const scopedCrm = {
    getLeadChannels: id => runtime.crm.getLeadChannels(id),
    analyticsSnapshot(...args) {
      const snapshot = runtime.crm.analyticsSnapshot(...args);
      const leads = snapshot.leads.filter(lead => canAccessLead(user, lead));
      const ids = new Set(leads.map(lead => lead.id));
      return { ...snapshot, leads,
        messages: snapshot.messages.filter(row => ids.has(row.lead_id)),
        events: snapshot.events.filter(row => ids.has(row.lead_id)),
        sessions: snapshot.sessions.filter(row => ids.has(row.lead_id)),
        touches: hasPermission(user, 'tracking.view') ? snapshot.touches.filter(row => ids.has(row.lead_id)) : []
      };
    }
  };
  const analytics = createAnalytics({ crm: scopedCrm, team: runtime.team, channels: () => runtime.pool.listChannels({includeArchived:true}) });
  const queryFor = query => hasPermission(user, 'dashboard.view_team') ? query : { ...query, userId: user.id };
  return {
    dashboard(query) {
      const data = analytics.dashboard(queryFor(query));
      if (!hasPermission(user, 'dashboard.view_team')) data.attendants = data.attendants.filter(row => row.id === user.id);
      if (!hasPermission(user, 'tracking.view')) { data.sources = []; data.traffic = null; for (const lead of data.leads) delete lead.attribution; }
      return { ...data, accessScope: hasPermission(user, 'dashboard.view_team') ? 'team' : 'personal' };
    },
    leadMetrics(id, query) {
      const data = analytics.leadMetrics(id, queryFor(query));
      if (!hasPermission(user, 'tracking.view')) delete data.attribution;
      return data;
    },
    exportCsv: query => analytics.exportCsv(queryFor(query)),
    prepareResponseTiming: query => analytics.prepareResponseTiming(queryFor(query))
  };
}

export function canReadAttachment(user, crm, id) {
  const references = crm.attachmentAccess(id);
  if (references.shared && ['inbox.view','quickReplies.manage','automations.view','ai.view'].some(cap => hasPermission(user, cap))) return true;
  return hasPermission(user, 'inbox.view') && references.leadIds.some(leadId => canAccessLead(user, crm.get(leadId)));
}
