import { createHash, X509Certificate } from 'node:crypto';
import { isPostgresWorkspaceId } from '../core/postgres.js';
import { readPrivateTlsAuthority } from '../core/transport.js';
import { readPrivateValidationSettings } from '../core/private-validation-settings.js';
import { createPinnedLoopbackJson } from '../core/local-pinned-https.js';

const fields = ['actorId', 'certificateFile', 'port', 'workflowId', 'workspaceId'];
const logicalUrl = 'https://workflow-validation.example.org/event';
const signalName = 'qualification.validation';
const invalid = () => new Error('Confira o perfil privado do receptor de automação.');
const unavailable = () => new Error('O receptor de automação não confirmou o efeito.');
const toUuid = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');

export async function readWorkflowHttpValidationProfile(path) {
  try {
    const input = await readPrivateValidationSettings(path);
    if (!input || Object.keys(input).sort().join() !== fields.join()) throw invalid();
    const { actorId, certificateFile, port, workflowId, workspaceId } = input;
    if (!isPostgresWorkspaceId(workspaceId) || workflowId === 'default' || !isPostgresWorkspaceId(workflowId) ||
      !(actorId === 'owner' || (actorId !== 'default' && isPostgresWorkspaceId(actorId))) ||
      !Number.isInteger(port) || port < 1024 || port > 65535) throw invalid();

    const authorities = await readPrivateTlsAuthority(certificateFile);
    if (authorities.length !== 1) throw invalid();
    const trusted = new X509Certificate(authorities[0]);
    const requestJson = createPinnedLoopbackJson({ port, trusted, unavailable });
    const connectionId = toUuid(['workflow-validation', workspaceId, workflowId, actorId, logicalUrl]);
    const destination = Object.freeze({ connectionId,
      registrationRevision: toUuid([connectionId, port, trusted.fingerprint256]), signal: signalName });

    return {
      select(scope) {
        return scope.workspaceId === workspaceId && scope.actorId === actorId && scope.workflowId === workflowId &&
          scope.url === logicalUrl && scope.signal === signalName ? destination : null;
      },
      send(command, beforeWrite, signal) {
        if (command.workspaceId !== workspaceId || Object.keys(destination).some(field => command[field] !== destination[field])) {
          throw unavailable();
        }
        const payload = Buffer.from(JSON.stringify({ id: command.id, workspaceId, attemptId: command.attemptId, ...destination }));
        return requestJson({ path: '/validation/workflow/effect', payload, signal, limit: 2048,
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': command.id } }, async () => {
          if (!await beforeWrite()) throw unavailable();
        });
      }
    };
  } catch { throw invalid(); }
}
