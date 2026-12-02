import { readPrivateValidationSettings } from '../core/private-validation-settings.js';
import { createSyntheticImapSampler } from './imap-validation.js';
import { readPrivateTlsAuthority } from '../core/transport.js';
import { isPostgresWorkspaceId } from '../core/postgres.js';

const accountId = '4ed6e8d6-26f6-455d-a9ef-798b278396b3';
const fields = ['certificateFile', 'ownerUserId', 'password', 'port', 'workspaceId'];
const invalid = () => new Error('Confira o arquivo privado da caixa IMAP de validação.');


export async function readEmailImapValidationProfile(path) {
  try {
    const settings = await readPrivateValidationSettings(path);
    if (!settings || Object.keys(settings).sort().join() !== fields.join()) throw invalid();
    const { workspaceId, ownerUserId, certificateFile, password, port } = settings;
    if (!isPostgresWorkspaceId(workspaceId) || !(ownerUserId === 'owner'
      || (ownerUserId !== 'default' && isPostgresWorkspaceId(ownerUserId)))) throw invalid();
    const certificates = await readPrivateTlsAuthority(certificateFile);
    if (certificates.length !== 1) throw invalid();
    const mailbox = { id: accountId, ownerUserId, name: 'Recepção IMAP de validação', email: 'crm-imap@example.test',
      shared: false, native: false, provider: 'custom', syntheticInbound: true };
    return { workspaceId, mailbox, sampler: createSyntheticImapSampler({ port, password, certificate: certificates[0] }) };
  } catch { throw invalid(); }
}

export const validationImapAccountId = accountId;
