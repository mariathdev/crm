import assert from 'node:assert/strict';
import test from 'node:test';

test('a reautenticação pela empresa não é substituída por respostas antigas da aba', async t => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const conflict = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  const navigation = [];
  const attributes = new Set(['data-access-ready']);
  let loaded = false;
  const fetch = async path => {
    if (path === '/api/auth/me') {
      if (loaded) return refresh.promise;
      loaded = true;
      return Response.json({ user: { id: 'owner', workspaceId } });
    }
    if (path === '/api/conflict') return conflict.promise;
    assert.equal(path, '/api/session-expired');
    return Response.json({ code: 'authentication_required' }, { status: 401 });
  };
  Object.assign(globalThis, {
    window: { fetch, dispatchEvent() {} },
    document: {
      querySelector: () => null, getElementById: () => null,
      documentElement: { dataset: {}, removeAttribute: name => attributes.delete(name) }
    },
    location: {
      origin: 'https://crm.example.test', href: 'https://crm.example.test/',
      replace: url => navigation.push(url), reload: () => navigation.push('reload')
    }
  });
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.location;
  });
  const { reauthenticate } = await import('../../web/session.js');
  await window.crmSessionReady;
  const pending = [window.crmRefreshSession(), window.fetch('/api/conflict')];
  await Promise.all([window.fetch('/api/session-expired'), window.fetch('/api/session-expired')]);
  assert.deepEqual(navigation, []);
  refresh.resolve(Response.json({ code: 'authentication_required' }, { status: 401 }));
  await assert.rejects(pending[0], /verificar seu acesso/);
  assert.deepEqual(navigation, [`/login?workspace=${workspaceId}`]);
  reauthenticate(workspaceId);
  conflict.resolve(Response.json({ code: 'session_changed' }, { status: 409 }));
  await pending[1];
  assert.deepEqual(navigation, [`/login?workspace=${workspaceId}`]);
  assert.equal(attributes.has('data-access-ready'), false);
});
