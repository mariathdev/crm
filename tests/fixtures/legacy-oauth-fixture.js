import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createIntegrationOAuth } from '../../src/oauth/integration.js';
import { createPlatformOAuthApps } from '../../src/oauth/platform-apps.js';
import { at, edit } from './legacy-calendar-fixture.js';
import { temporaryDirectory } from './private-storage-fixture.js';

const file = 'integration-oauth.sqlite';
const marker = 'MIG43_PRIVADO';
const privateEmail = 'mig43-private@example.test';
const privateUrl = 'https://mig43-private.example.test';
const permissions = ['integrations.manage', 'calendar.manage', 'ads.manage'];
const app = name => ({ clientId: `${marker}-id-${name}`, clientSecret: `${marker}-segredo-${name}`, publicBaseUrl: privateUrl });
const oauthEdit = (directory, operation) => edit(directory, file, operation);

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-legacy-oauth-');
  const ownerEmail = 'owner@example.test';
  const password = 'Senha sintética de inventário OAuth';
  const auth = createAuth({ directory, ownerEmail });
  let peer, absent, unprovisioned, peerDirectory, member, otherMember;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email: ownerEmail, token, password }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    member = auth.createTeamMember({ name: marker, email: privateEmail, password, jobRole: 'sdr' }, request).member;
    otherMember = auth.createTeamMember({ name: marker, email: 'mig43-second@example.test', password, jobRole: 'sdr' }, request).member;
    peer = auth.createWorkspace({ name: 'Segunda empresa' }, request).workspace.id;
    absent = auth.createWorkspace({ name: 'Empresa sem cofre' }, request).workspace.id;
    unprovisioned = auth.createWorkspace({ name: 'Empresa sem caixa' }, request).workspace.id;
    peerDirectory = auth.workspaceDirectory(peer);
    for (const path of [directory, peerDirectory, auth.workspaceDirectory(absent)]) {
      mkdirSync(path, { recursive: true });
      openCrm(join(path, 'inbox.sqlite')).close();
    }
    auth.updateTeamMember(member.id, { active: false }, request);
  } finally { auth.close(); }

  const calls = [];
  const transport = async value => {
    const url = new URL(value);
    calls.push(url.hostname);
    let data;
    if (url.pathname.endsWith('/token') || url.pathname.endsWith('/access_token')) {
      data = { access_token: marker + '-access', refresh_token: marker + '-refresh', expires_in: 3600 };
    } else if (url.pathname.endsWith('/permissions')) {
      data = { data: ['ads_management', 'business_management'].map(permission => ({ permission, status: 'granted' })) };
    } else data = { sub: marker + '-provider', id: marker + '-provider', name: marker, mail: privateEmail, email: privateEmail, email_verified: true };
    return { ok: true, status: 200, data };
  };
  const central = join(directory, 'platform-oauth');
  const registry = createPlatformOAuthApps({ directory: central });
  let oauth, other;
  const actor = (id, workspaceId) => ({ id, workspaceId, permissions });
  const start = (service, provider, who, capabilities) => {
    const browser = marker + '-browser-' + provider;
    const started = service.start({ provider, services: capabilities }, who, browser);
    const state = new URL(started.url).searchParams.get('state');
    return { state, browser };
  };
  const stage = (service, provider, { state }) => service.stageCallback({ provider, state, code: marker + '-code' });
  const grant = async (service, provider, who, scopes) => {
    const started = start(service, provider, who, scopes);
    const { ticket } = stage(service, provider, started);
    const { account } = await service.finishCallback({ ticket, actor: who, sessionId: started.browser });
    return { id: account.id, ticket, state: started.state };
  };
  try {
    registry.configure('google', app('central-google'));
    registry.configure('meta', app('central-meta'));
    let time = 0;
    const now = () => Date.parse(at(1)) + time++;
    oauth = createIntegrationOAuth({ directory, now, transport });
    other = createIntegrationOAuth({ directory: peerDirectory, workspaceId: peer, appRegistry: registry, now, transport });
    oauth.configureApp('google', app('local-google'));
    oauth.configureApp('microsoft', app('local-microsoft'));
    const historicalGoogle = await grant(oauth, 'google', actor(member.id, 'default'), ['calendar']);
    const historicalMicrosoft = await grant(oauth, 'microsoft', actor('owner', 'default'), ['calendar']);
    oauth.configureApp('microsoft', app('local-microsoft-revised'));
    const pending = start(oauth, 'google', actor('owner', 'default'), ['calendar']);
    const staged = stage(oauth, 'microsoft', start(oauth, 'microsoft', actor('owner', 'default'), ['calendar']));
    const connected = await grant(other, 'meta', actor('owner', peer), ['ads']);
    const removed = await grant(other, 'google', actor('owner', peer), ['calendar']);
    other.removeAccount(removed.id, actor('owner', peer));
    return { directory, peerDirectory, central, peer, absent, unprovisioned, member, otherMember, calls,
      historicalGoogle, historicalMicrosoft, connected, removed, pending, staged };
  } finally {
    other?.close();
    oauth?.close();
    registry.close();
  }
}

export { app, file, fixture as legacyOAuthFixture, marker, oauthEdit, privateEmail, privateUrl };
