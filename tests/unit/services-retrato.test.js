// Teste de caracterização de src/workspace/services.js.
// A maior parte das rotas depende de ganchos do runtime PostgreSQL, que não existem no modo SQLite local.
// Por isso o runtime aqui é um "fantasma": cada propriedade e chamada devolve outro fantasma e fica registrada.
// O retrato guarda, para cada requisição, a resposta, o erro e a sequência de chamadas ao runtime, em duas
// configurações (com e sem ganchos) e dois perfis de usuário (todas as permissões e só leitura de conversas).
// Para regravar de propósito: CRM_RETRATO_GRAVAR=1 node --test tests/unit/services-retrato.test.js
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test, { mock } from 'node:test';
import { allPermissions } from '../../src/auth/permissions.js';
import { handleWorkspaceServices } from '../../src/workspace/services.js';

const FIXTURE = new URL('../fixtures/services-retrato.json', import.meta.url);
const U = '11111111-1111-4111-8111-111111111111';

const ghosts = new WeakSet();
function ghost(name, calls) {
  const target = function ghostTarget() {};
  const proxy = new Proxy(target, {
    get(_, prop) {
      if (prop === 'then') return undefined;
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === Symbol.iterator) return function* empty() {};
      if (prop === 'toJSON') return () => `<fantasma ${name}>`;
      if (typeof prop === 'symbol') return undefined;
      return ghost(`${name}.${prop}`, calls);
    },
    apply(_, self, args) {
      let shown;
      try { shown = JSON.stringify(args, (k, v) => (typeof v === 'function' ? '<fn>' : v)); } catch { shown = '<args>'; }
      calls.push(`${name}(${shown})`);
      const callback = args.find(value => typeof value === 'function' && !ghosts.has(value));
      // Ganchos como readX(entrada, async tx => ...) executam o callback com uma transação fantasma.
      if (callback) return (async () => callback(ghost(`${name}#tx`, calls)))();
      return ghost(`${name}()`, calls);
    },
    has() { return true; },
    ownKeys() { return ['prototype']; },
    getPrototypeOf() { return null; }
  });
  ghosts.add(proxy);
  return proxy;
}

function makeRuntime(hooks, calls) {
  const base = { crm: ghost('crm', calls), emailService: ghost('email', calls), operations: ghost('ops', calls), publishUpdate: () => { calls.push('publishUpdate()'); }, imapEmailAccountId: U };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === 'symbol' || !hooks) return undefined;
      return ghost(`runtime.${prop}`, calls);
    },
    has(target, prop) { return prop in target || hooks; }
  });
}

const paths = [
  '/api/pipelines', `/api/pipelines/${U}`, `/api/pipelines/${U}/stages`, '/api/pipelines/default', '/api/pipelines/default/stages', '/api/pipelines/x',
  '/api/pipeline-routing', '/api/pipeline-routing/preview', '/api/pipeline-routing/draft', '/api/pipeline-routing/activation', '/api/workspace-context',
  '/api/email/accounts', `/api/email/accounts/${U}`, `/api/email/accounts/${U}/test`, `/api/email/accounts/${U}/sync`,
  '/api/email/messages', '/api/email/messages/send', `/api/email/messages/${U}`, `/api/email/messages/${U}/link`, `/api/email/messages/${U}/create-lead`, `/api/email/attachments/${U}`,
  '/api/tasks', `/api/tasks/${U}`, '/api/tasks/suggestions', '/api/task-alerts', `/api/task-alerts/${U}`,
  '/api/calendars', `/api/calendars/${U}`, `/api/calendars/${U}/sync`, `/api/calendars/${U}/import`, `/api/calendars/${U}/export`, `/api/calendars/${U}/availability`, '/api/calendars/abc/export',
  '/api/calendar-events', `/api/calendar-events/${U}`, `/api/calendar-events/${U}/export`, '/api/calendar-events/abc/export',
  '/api/meeting-settings', '/api/meeting-settings/rotate', `/api/meetings/${U}/sessions`, `/api/meetings/${U}/transcribe`, `/api/meetings/${U}/transcripts`,
  '/api/transcripts', `/api/transcripts/${U}`, `/api/transcripts/${U}/finish`, '/api/transcripts/abc',
  '/api/company-profile', '/api/company-files', `/api/company-files/${U}`, `/api/company-files/${U}/download`, '/api/company-files/abc/download', '/api/company-files/abc',
  '/api/desconhecida', '/api/pipelinesX', '/api/email', '/api/tasks/x/y'
];
const queries = ['', 'leadId=1&accountId=' + U + '&calendarId=abc&from=2030-01-01T00:00:00Z&to=2030-01-02T00:00:00Z&limit=5&q=x'];
const bodies = [{}, { leadId: 1, name: 'Nome', content: 'BEGIN:VCALENDAR\nEND:VCALENDAR', calendarId: 'abc', provider: 'local', transcriptionProvider: 'auto', title: 'T', status: 'done', stages: [{ name: 'a' }], rules: [], commandId: U, sessionId: U, to: 'a@example.test', subject: 'S' }];
const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const users = {
  admin: { id: 'u1', email: 'a@example.test', name: 'Admin', role: 'owner', workspaceId: 'default', permissions: allPermissions, permissionRevision: 1, workspace: { id: 'default', name: 'Empresa' } },
  leitor: { id: 'u2', email: 'b@example.test', name: 'Leitor', role: 'agent', workspaceId: 'default', permissions: ['inbox.view'], permissionRevision: 1, workspace: { id: 'default', name: 'Empresa' } }
};

async function script() {
  const log = [];
  for (const hooks of [true, false]) {
    for (const [who, user] of Object.entries(users)) {
      for (const path of paths) {
        for (const method of methods) {
          for (const query of method === 'GET' || method === 'DELETE' ? queries : [queries[0]]) {
            for (const [bodyIndex, body] of (method === 'GET' || method === 'DELETE' ? [bodies[0]] : bodies).entries()) {
              const calls = [];
              const headers = {};
              let status; let payload; let ended = false;
              const response = {
                headersSent: false,
                setHeader: (name, value) => { headers[name.toLowerCase()] = String(value); },
                getHeader: name => headers[name.toLowerCase()],
                writeHead: (code, extra) => { status = code; if (extra) for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = String(v); },
                write: chunk => { payload = (payload ?? '') + String(chunk); },
                end: chunk => { ended = true; if (chunk !== undefined) payload = (payload ?? '') + String(chunk); },
                on() {}, once() {}, emit() {}
              };
              const label = `${hooks ? 'ganchos' : 'sem-ganchos'} ${who} ${method} ${path}${query ? '?q' : ''}${method === 'GET' || method === 'DELETE' ? '' : ' b' + bodyIndex}`;
              let outcome;
              try {
                outcome = await handleWorkspaceServices({
                  runtime: makeRuntime(hooks, calls), user, path, method, params: new URLSearchParams(query),
                  request: { headers: {}, url: path, method }, response, port: 3000,
                  readJson: async () => structuredClone(body), currentMember: () => ({ id: user.id }), requirePipelineEditor: () => { calls.push('requirePipelineEditor()'); }
                });
              } catch (error) {
                outcome = { lancou: { name: error.name, message: error.message, status: error.status, code: error.code } };
              }
              let shown = payload;
              if (typeof shown === 'string' && shown.length > 400) shown = shown.slice(0, 400) + `…(${payload.length})`;
              log.push([label, { outcome, status, ended, shown, headers, calls }]);
            }
          }
        }
      }
    }
  }
  return log;
}

test('retrato dos serviços da empresa: respostas, erros e chamadas ao runtime permanecem idênticos', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2030, 0, 1) });
  let uuids = 0;
  const original = crypto.randomUUID;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++uuids).padStart(12, '0')}`;
  syncBuiltinESMExports();
  let log;
  try { log = await script(); } finally {
    crypto.randomUUID = original;
    syncBuiltinESMExports();
    mock.timers.reset();
  }
  const text = JSON.stringify(log, (k, v) => (typeof v === 'bigint' ? Number(v) : v), 1);
  if (process.env.CRM_RETRATO_GRAVAR === '1') { writeFileSync(FIXTURE, text + '\n'); return; }
  const gravado = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  const atual = JSON.parse(text);
  assert.equal(atual.length, gravado.length);
  for (const [index, [label, value]] of atual.entries()) {
    assert.equal(label, gravado[index][0]);
    assert.deepEqual(value, gravado[index][1], `requisição ${label}`);
  }
});
