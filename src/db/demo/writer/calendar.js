import { RequestError } from '../../../http/utils.js';
import { withWorkspaceTransaction } from '../../core/postgres.js';

// Agenda do ensaio de escrita: leitura, exportação, importação ICS, eventos e disponibilidade.
export function createWriterCalendar({ writerPool, workspaceId, auth, calendarArchive, calendarEvents, calendarRecords, calendarValidationDestination, calendarEventRights, readCalendarPublicationState }) {
  let calendarAccessVersion = 0;
  return {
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
  };
}
