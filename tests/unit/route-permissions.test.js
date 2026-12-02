import test from 'node:test';
import assert from 'node:assert/strict';
import { enforceRoutePermissions } from '../../src/auth/route-permissions.js';
import { allPermissions } from '../../src/auth/permissions.js';

const call = (permissions, path, method = 'GET', query = '') => enforceRoutePermissions({
  user: { id: 'test', workspaceRole: 'admin', role: 'owner', jobRole: 'administrador', permissions },
  path, method, params: new URLSearchParams(query)
});
const denied = (permissions, path, method = 'GET', query = '') => assert.throws(() => call(permissions, path, method, query), error => error.status === 403 && error.message.includes('acesso'));

test('role names and a global owner label never bypass denied capabilities', () => {
  for (const [path, method] of [['/api/board', 'GET'], ['/api/channels', 'POST'], ['/api/leads/1', 'POST'], ['/api/workflows', 'POST'], ['/api/mail/settings', 'PUT']]) denied([], path, method);
  assert.doesNotThrow(() => call([], '/api/events'));
  assert.doesNotThrow(() => call([], '/app.js'));
});
test('view, send and management capabilities do not silently grant one another', () => {
  call(['inbox.view'], '/api/board');
  call(['inbox.reply'], '/api/leads/1', 'POST');
  denied(['inbox.view'], '/api/leads/1', 'POST');
  denied(['inbox.reply'], '/api/board');
  call(['leads.edit'], '/api/leads/1', 'PATCH');
  denied(['leads.view'], '/api/leads/1', 'PATCH');
  call(['pipeline.manage'], '/api/pipeline', 'PUT');
  denied(['leads.edit'], '/api/pipeline', 'PUT');
});
test('the lead center requires creation and lead visibility independently of editing, messaging, and export', () => {
  const path = '/api/contact-tools';
  for (const read of ['leads.view', 'inbox.view']) {
    call(['leads.create', read], path, 'POST');
    denied(['leads.edit', read], path, 'POST');
    denied(['leads.create', read], path);
    call(['dashboard.export', read], path);
  }
  denied(['leads.create', 'leads.edit'], path, 'POST');
  denied(['dashboard.export'], path);
  denied(['leads.create', 'leads.view'], '/api/leads/1', 'PATCH');
  denied(['leads.create', 'inbox.view'], '/api/leads/1', 'POST');
});
test('pairing credentials require channel management even for normal readers', () => {
  for (const path of ['/api/channel', '/api/channels/primary']) {
    call(['inbox.view'], path);
    denied(['inbox.view'], path, 'GET', 'pairing=1');
    call(['channels.manage'], path, 'GET', 'pairing=1');
  }
  denied(['channels.view'], '/api/channels/primary/connect', 'POST');
  call(['channels.manage'], '/api/channels/primary/connect', 'POST');
});
test('credential-bearing webhook URLs require integration management', () => {
  const path = '/api/workflows/flow-id/webhook';
  denied(['automations.view'], path);
  denied(['automations.manage', 'integrations.view'], path);
  call(['automations.view', 'integrations.manage'], path);
  call(['automations.manage', 'integrations.manage'], path + '/rotate', 'POST');
  denied(['automations.view'], '/api/workflows/flow-id/logs');
  call(['automations.view', 'audit.view'], '/api/workflows/flow-id/logs');
});
test('saved reply downloads require shared media permission', () => {
  const path = '/api/quick-replies/1/attachment';
  call(['inbox.view'], path);
  call(['quickReplies.manage'], path);
  call(['automations.view'], path);
  denied(['inbox.reply'], path);
  denied(['leads.view'], path);
  denied(['quickReplies.manage'], path, 'DELETE');
});
test('report exports require both dashboard access and explicit export permission', () => {
  denied(['dashboard.export'], '/api/dashboard/export');
  denied(['dashboard.view'], '/api/dashboard/export');
  call(['dashboard.view', 'dashboard.export'], '/api/dashboard/export');
  call(['dashboard.view_team', 'dashboard.export'], '/api/dashboard/export');
  denied(['inbox.view', 'leads.view'], '/api/leads/1/metrics');
  call(['dashboard.view'], '/api/leads/1/metrics');
});
test('email configuration requires team administration and explicit settings access', () => {
  denied(['team.manage'], '/api/mail/settings');
  denied(['settings.view'], '/api/mail/settings');
  call(['team.manage', 'settings.view'], '/api/mail/settings');
  denied(['team.manage', 'settings.view'], '/api/mail/settings', 'PUT');
  call(['team.manage', 'settings.manage'], '/api/mail/settings', 'PUT');
  denied(['settings.manage'], '/api/mail/send-test', 'POST');
  call(['team.manage', 'settings.manage'], '/api/mail/send-test', 'POST');
  for (const [path, method] of [['/api/team/invitations', 'GET'], ['/api/team/invitations', 'POST'], ['/api/team/invitations/id', 'DELETE'], ['/api/team/invitations/id/resend', 'POST']]) {
    denied(['team.view'], path, method);
    call(['team.manage'], path, method);
  }
});
test('all mutation families are guarded independently from read access', () => {
  const samples = [
    ['ai.manage','ai.view','/api/ai/providers/openai','PUT'],
    ['ai.manage','ai.view','/api/ai/agents/id/test','POST'],
    ['automations.manage','automations.view','/api/workflows/id/run','POST'],
    ['automations.manage','automations.view','/api/flows/1','DELETE'],
    ['campaigns.manage','campaigns.view','/api/campaigns','POST'],
    ['tracking.manage','tracking.view','/api/tracking/rotate','POST'],
    ['quickReplies.manage','inbox.view','/api/quick-replies','POST'],
    ['inbox.reply','inbox.view','/api/leads/1/scheduled/2','DELETE'],
    ['leads.create','leads.view','/api/demo/inbound','POST']
  ];
  for (const [write, read, path, method] of samples) { denied([read], path, method); call([write], path, method); }
});
test('unknown APIs and unsupported verbs remain denied even with every permission', () => {
  denied(allPermissions, '/api/new-secret-endpoint');
  denied(allPermissions, '/api/board', 'DELETE');
  denied(allPermissions, '/api/leads/1', 'DELETE');
  denied(allPermissions, '/api/channels/primary/connect');
});
