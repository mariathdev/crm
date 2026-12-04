import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDemoPostgresAuth } from '../../src/db/demo/postgres-auth.js';

test('o aceite e a revogação respondem após gravar com captura local desativada', async () => {
  const invitation = { id: 'a87fa343-0b24-45f2-b4aa-804437df32da', status: 'revoked' };
  const user = { id: 'pessoa', workspaceId: 'default' };
  const token = 's'.repeat(43);
  const auth = createDemoPostgresAuth({
    captureInvitation: false,
    invitations: {
      async accept(_, __, finish) {
        const response = await finish({ user, accessVersion: 'v1' });
        return { ...response, acceptedInvitation: { id: invitation.id } };
      },
      async revoke(id, requireActor) {
        assert.equal(id, invitation.id);
        assert.equal((await requireActor()).id, 'owner');
        return { invitation };
      }
    },
    sessions: {
      issue: async () => token,
      read: async () => ({ userId: 'owner', workspaceId: 'default', accessVersion: 'v2' })
    },
    identity: {
      browserIdentity: async () => ({
        user: { id: 'owner', workspaceId: 'default', permissions: ['team.manage'] },
        accessVersion: 'v2'
      })
    }
  });

  const accepted = await auth.acceptInvitation({}, { headers: {}, crmTrustedHttps: true });
  assert.equal(accepted.user, user);
  assert.match(accepted.cookies[0], new RegExp(`follow_leadz_session=${token}.*; Secure$`));
  let result;
  assert.equal(await auth.handleRoute({
    path: '/api/team/invitations/' + invitation.id,
    method: 'DELETE',
    request: { headers: { cookie: 'follow_leadz_session=' + token } },
    response: { setHeader() {} },
    json: (_, status, payload) => { result = { status, payload }; }
  }), true);
  assert.deepEqual(result, { status: 200, payload: { invitation } });
});
