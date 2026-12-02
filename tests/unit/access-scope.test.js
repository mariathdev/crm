import test from 'node:test';
import assert from 'node:assert/strict';
import { openCrm } from '../../src/crm.js';
import { canAccessLead } from '../../src/auth/permissions.js';
import { requireLeadAccess, visibleLead, scopedAnalytics, canReadAttachment } from '../../src/auth/scope.js';

const query = { from: '2026-11-12', to: '2026-11-12', timezone: 'UTC' };
const alice = { id: 'alice', name: 'Alice', jobRole: 'atendente', workspaceRole: 'agent', permissions: ['leads.view', 'inbox.view', 'dashboard.view', 'dashboard.export'] };
const withPermissions = (user, ...extra) => ({ ...user, permissions: [...new Set([...user.permissions, ...extra])] });
const metadata = (at, userId = 'alice') => ({ createdAt: `2026-11-12T${at}:00Z`, userId, userName: userId === 'alice' ? 'Alice' : 'Bruno', senderKind: 'human', channelId: 'primary' });
const incoming = (number, id, at, body = 'Olá', extra = {}) => ({ channel: 'whatsapp', address: `${number}@s.whatsapp.net`, account: 'primary', channelId: 'primary', externalId: id, createdAt: `2026-11-12T${at}:00Z`, body, ...extra });
const media = label => ({ bytes: Buffer.from(label), kind: 'file', name: `${label}.txt`, mime: 'text/plain' });
function fixture() {
  const crm = openCrm(':memory:', { externalAutomations: true });
  const own = crm.captureLead({ channel: 'whatsapp', address: '5511000000101@s.whatsapp.net', name: 'Lead Own Visible', createdAt: '2026-11-12T09:00:00Z', channelId: 'primary', traffic: { utm_source: 'own-source-secret', utm_campaign: 'own-campaign-secret', occurredAt: '2026-11-12T09:00:00Z' } });
  crm.receive(incoming('5511000000101', 'own-first', '09:00', 'Mensagem privada própria', { media: media('own-private-asset') }));
  crm.assignLead(own.id, { id: 'alice', name: 'Alice' }, metadata('09:01'));
  crm.recordOutbound(own.id, 'peer-on-own', 'Primeira resposta por Bruno', false, null, 'primary', metadata('09:02', 'bruno'));
  crm.receive(incoming('5511000000101', 'own-second', '09:03'));
  crm.recordOutbound(own.id, 'own-reply', 'Resposta da Alice', false, null, 'primary', metadata('09:04'));
  crm.handoff(own.id, false, metadata('09:05'));

  const other = crm.captureLead({ channel: 'whatsapp', address: '5511000000102@s.whatsapp.net', name: 'Lead Foreign Hidden', createdAt: '2026-11-12T10:00:00Z', channelId: 'primary', traffic: { utm_source: 'foreign-source-secret', utm_campaign: 'foreign-campaign-secret', occurredAt: '2026-11-12T10:00:00Z' } });
  crm.receive(incoming('5511000000102', 'other-first', '10:00', 'Mensagem privada estrangeira', { media: media('foreign-private-asset') }));
  crm.assignLead(other.id, { id: 'bruno', name: 'Bruno' }, metadata('10:01', 'bruno'));
  crm.recordOutbound(other.id, 'other-reply', 'Resposta secreta do Bruno', false, null, 'primary', metadata('10:03', 'bruno'));
  crm.receive(incoming('5511000000102', 'other-second', '10:04'));
  crm.recordOutbound(other.id, 'other-reply-second', 'Outra resposta secreta', false, null, 'primary', metadata('10:05', 'bruno'));
  crm.setOutcome(other.id, { outcome: 'won', value: 9000 }, metadata('10:06', 'bruno'));

  const unassigned = crm.captureLead({ channel: 'whatsapp', address: '5511000000103@s.whatsapp.net', name: 'Lead Unassigned Queue', createdAt: '2026-11-12T11:00:00Z', channelId: 'primary', traffic: { utm_source: 'unassigned-source', occurredAt: '2026-11-12T11:00:00Z' } });
  crm.receive(incoming('5511000000103', 'unassigned-first', '11:00'));
  crm.setOutcome(unassigned.id, { outcome: 'lost', lostReason: 'Sem orçamento' }, metadata('11:05', 'bruno'));

  return {
    crm, own, other, unassigned,
    team: () => [{ id: 'alice', name: 'Alice' }, { id: 'bruno', name: 'Bruno' }],
    pool: { listChannels: () => [{ id: 'primary', name: 'Comercial' }] },
    close: () => crm.close()
  };
}

test('board scopes use persisted assignment: own, queue and all-company access require separate selections', () => {
  const f = fixture();
  try {
    const boardFor = user => f.crm.leads().filter(lead => canAccessLead(user, lead)).map(lead => lead.id).sort((a, b) => a - b);
    assert.deepEqual(boardFor(alice), [f.own.id]);
    assert.deepEqual(boardFor(withPermissions(alice, 'leads.view_unassigned')), [f.own.id, f.unassigned.id]);
    assert.deepEqual(boardFor(withPermissions(alice, 'leads.view_all')), [f.own.id, f.other.id, f.unassigned.id]);
    assert.deepEqual(boardFor({ ...alice, workspaceRole: 'admin', jobRole: 'administrador' }), [f.own.id]);
    assert.equal(requireLeadAccess(alice, f.crm.get(f.own.id)).id, f.own.id);
    assert.throws(() => requireLeadAccess(alice, f.crm.get(f.other.id)), error => error.status === 404);
    assert.throws(() => requireLeadAccess(alice, undefined), error => error.status === 404);
    f.crm.assignLead(f.own.id, { id: 'bruno', name: 'Bruno' }, metadata('12:00', 'bruno'));
    assert.deepEqual(boardFor(alice), []);
    assert.throws(() => requireLeadAccess(alice, f.crm.get(f.own.id)), error => error.status === 404);
  } finally { f.close(); }
});

test('lead-only viewing removes message previews, drafts and attribution without changing stored data', () => {
  const crm = openCrm(':memory:');
  try {
    const received = crm.receive(incoming('5511000000199', 'preview', '08:00', 'Qual é o preço?'));
    crm.assignLead(received.id, { id: 'alice', name: 'Alice' }, metadata('08:01'));
    crm.recordTouch(received.id, { utm_source: 'private-source', utm_campaign: 'private-campaign', gclid: 'private-click', occurredAt: '2026-11-12T08:00:00Z' });
    const stored = crm.leads().find(lead => lead.id === received.id);
    assert.ok(stored.draft);
    assert.ok(stored.last_message);
    assert.ok(stored.last_activity);
    assert.equal(stored.attribution.firstTouch.gclid, 'private-click');
    const leadOnly = { ...alice, permissions: ['leads.view'] };
    const redacted = visibleLead(leadOnly, stored);
    for (const key of ['draft', 'last_message', 'last_activity', 'attribution']) assert.equal(Object.hasOwn(redacted, key), false);
    assert.equal(redacted.name, stored.name);
    assert.equal(redacted.assigned_user_id, 'alice');
    const inbox = visibleLead(alice, stored);
    assert.equal(inbox.last_message, stored.last_message);
    assert.equal(inbox.draft, stored.draft);
    assert.equal(Object.hasOwn(inbox, 'attribution'), false);
    const tracking = visibleLead(withPermissions(alice, 'tracking.view'), stored);
    assert.equal(tracking.attribution.firstTouch.gclid, 'private-click');
    assert.equal(crm.get(received.id).attribution.firstTouch.gclid, 'private-click');
    assert.ok(crm.get(received.id).draft);
  } finally { crm.close(); }
});

test('attachment authorization follows message and schedule references, while shared replies remain available', () => {
  const f = fixture();
  try {
    const ownAttachment = f.crm.page(f.own.id).messages.find(row => row.audio_id).audio_id;
    const otherAttachment = f.crm.page(f.other.id).messages.find(row => row.audio_id).audio_id;
    assert.equal(canReadAttachment(alice, f.crm, ownAttachment), true);
    assert.equal(canReadAttachment(alice, f.crm, otherAttachment), false);
    assert.equal(canReadAttachment(withPermissions(alice, 'leads.view_all'), f.crm, otherAttachment), true);
    assert.equal(canReadAttachment({ ...alice, permissions: ['leads.view'] }, f.crm, ownAttachment), false);
    const shared = f.crm.addQuickReply('Material compartilhado', '', media('shared-asset'));
    assert.equal(canReadAttachment(alice, f.crm, shared.audio_id), true);
    assert.equal(canReadAttachment({ id: 'readonly-ai', permissions: ['ai.view'] }, f.crm, shared.audio_id), true);
    assert.equal(canReadAttachment({ id: 'empty', permissions: [] }, f.crm, shared.audio_id), false);
    const queued = f.crm.addQuickReply('Material temporário', '', media('scheduled-asset'));
    f.crm.startFlow(f.other.id, 'primary', [{ body: 'Documento agendado', audio_id: queued.audio_id, delay: 0 }], '2026-11-12T12:00:00Z');
    f.crm.deleteQuickReply(queued.id);
    assert.deepEqual(f.crm.attachmentAccess(queued.audio_id), { leadIds: [f.other.id], shared: false });
    assert.equal(canReadAttachment(alice, f.crm, queued.audio_id), false);
    f.crm.startFlow(f.own.id, 'primary', [{ body: 'Documento permitido', audio_id: queued.audio_id, delay: 0 }], '2026-11-12T12:00:00Z');
    assert.equal(canReadAttachment(alice, f.crm, queued.audio_id), true);
    f.crm.deleteQuickReply(shared.id);
    assert.equal(canReadAttachment(alice, f.crm, shared.audio_id), false);
    assert.equal(canReadAttachment(alice, f.crm, 999999), false);
  } finally { f.close(); }
});

test('analytics filters authorized leads before counts, conversion events, rankings and CSV export', () => {
  const f = fixture();
  try {
    const managerOfOwnQueue = withPermissions(alice, 'dashboard.view_team', 'leads.view_unassigned', 'tracking.view');
    const analytics = scopedAnalytics(f, managerOfOwnQueue);
    const data = analytics.dashboard(query);
    assert.equal(data.accessScope, 'team');
    assert.equal(data.summary.totalLeads, 2);
    assert.equal(data.summary.leadsReceived, 2);
    assert.equal(data.summary.won, 0);
    assert.equal(data.summary.lost, 1);
    assert.equal(data.summary.humanMessages, 2);
    assert.deepEqual(data.leads.map(lead => lead.id).sort((a, b) => a - b), [f.own.id, f.unassigned.id]);
    assert.equal(data.attendants.find(person => person.id === 'bruno').humanMessages, 1);
    assert.equal(data.sources.some(source => source.source === 'foreign-source-secret'), false);
    const csv = analytics.exportCsv(query);
    assert.ok(csv.includes('Lead Own Visible'));
    assert.ok(csv.includes('Lead Unassigned Queue'));
    assert.equal(csv.includes('Lead Foreign Hidden'), false);
    assert.equal(csv.includes('foreign-source-secret'), false);
    assert.throws(() => analytics.leadMetrics(f.other.id, query), error => error.status === 404);
    const fullCompany = scopedAnalytics(f, withPermissions(managerOfOwnQueue, 'leads.view_all'));
    assert.equal(fullCompany.dashboard(query).summary.totalLeads, 3);
    assert.equal(fullCompany.dashboard(query).summary.won, 1);
    assert.ok(fullCompany.exportCsv(query).includes('Lead Foreign Hidden'));
  } finally { f.close(); }
});

test('personal dashboards and lead metrics cannot request a peer ranking or peer response statistics', () => {
  const f = fixture();
  try {
    const analytics = scopedAnalytics(f, withPermissions(alice, 'leads.view_all', 'tracking.view'));
    const data = analytics.dashboard({ ...query, userId: 'bruno' });
    assert.equal(data.accessScope, 'personal');
    assert.deepEqual(data.leads.map(lead => lead.id), [f.own.id]);
    assert.deepEqual(data.attendants.map(person => person.id), ['alice']);
    assert.equal(data.summary.humanMessages, 1);
    assert.equal(data.summary.responseSamples, 1);
    assert.equal(data.summary.handleSeconds, 60);
    const csv = analytics.exportCsv({ ...query, userId: 'bruno' });
    assert.ok(csv.includes('Lead Own Visible'));
    assert.equal(csv.includes('Lead Foreign Hidden'), false);
    const own = analytics.leadMetrics(f.own.id, { ...query, userId: 'bruno' });
    assert.equal(own.humanMessages, 1);
    assert.equal(own.responseSamples, 1);
    assert.equal(own.handlingSeconds, 60);
    assert.equal(own.firstResponseSeconds, null);
  } finally { f.close(); }
});

test('tracking denial removes attribution from dashboards, lead metrics and exported values', () => {
  const f = fixture();
  try {
    const analytics = scopedAnalytics(f, withPermissions(alice, 'leads.view_all', 'dashboard.view_team'));
    const data = analytics.dashboard(query);
    assert.deepEqual(data.sources, []);
    assert.equal(data.traffic, null);
    assert.ok(data.leads.every(lead => !Object.hasOwn(lead, 'attribution')));
    assert.equal(Object.hasOwn(analytics.leadMetrics(f.own.id, query), 'attribution'), false);
    const csv = analytics.exportCsv(query);
    assert.ok(csv.includes('Lead Own Visible'));
    for (const secret of ['own-source-secret', 'own-campaign-secret', 'foreign-source-secret', 'foreign-campaign-secret', 'unassigned-source']) assert.equal(csv.includes(secret), false);
    const tracked = scopedAnalytics(f, withPermissions(alice, 'tracking.view', 'dashboard.view_team')).dashboard(query);
    assert.equal(tracked.leads[0].attribution.firstTouch.utm_source, 'own-source-secret');
    assert.equal(tracked.sources[0].source, 'own-source-secret');
  } finally { f.close(); }
});
