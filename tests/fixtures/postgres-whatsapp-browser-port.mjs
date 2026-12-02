import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';

const workspace = process.env.CRM_TEST_WHATSAPP_WORKSPACE;
if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(workspace ?? '')) throw new Error('Workspace de validação ausente.');
const channelId = '35d9a699-69a4-4542-a222-0d6dc4268c2c';
const accountId = '19995550130@s.whatsapp.net';
const recipient = '19995550131@s.whatsapp.net';
const readyBody = 'Mensagem de validação pelo Inbox';
const unsureBody = 'Mensagem de validação sem confirmação';
let interrupted = false;
const adapter = Object.freeze({
  account: () => accountId,
  sendBoundText({ accountId: requested, whatsappRecipient, body }) {
    if (requested !== accountId || whatsappRecipient !== recipient || ![readyBody, unsureBody].includes(body)) {
      throw new Error('O destinatário ou texto da fixture mudou.');
    }
    if (body === unsureBody && !interrupted) {
      interrupted = true;
      throw new Error('Confirmação de teste interrompida.');
    }
    return { accountId, whatsappRecipient, providerReference: 'validation-' + randomUUID() };
  }
});
globalThis.crmWhatsAppBrowserAdapter = (workspaceId, id) => workspaceId === workspace && id === channelId ? adapter : undefined;

const server = new URL('../../src/server.js', import.meta.url).href;
const writer = new URL('../../src/db/demo/postgres-writer.js', import.meta.url).href;
const source = `import { openDemoPostgresWriter as open } from ${JSON.stringify(writer)};
  export const openDemoPostgresWriter = options => open({ ...options, whatsappValidationAdapter: globalThis.crmWhatsAppBrowserAdapter });`;
const fixture = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  return context.parentURL === server && result.url === writer ? { url: fixture, shortCircuit: true } : result;
} });
