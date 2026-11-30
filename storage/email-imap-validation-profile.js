import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createSyntheticImapSampler } from './email-imap-validation.js';
import { readPrivateTlsAuthority } from './postgres-transport.js';
import { isPostgresWorkspaceId } from './postgres.js';

const accountId = '4ed6e8d6-26f6-455d-a9ef-798b278396b3';
const fields = ['certificateFile', 'ownerUserId', 'password', 'port', 'workspaceId'];
const invalid = () => new Error('Confira o arquivo privado da caixa IMAP de validação.');

async function settingsFrom(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw invalid();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077
      || stat.size < 1 || stat.size > 2048) throw invalid();
    const bytes = Buffer.alloc(stat.size + 1);
    try {
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== stat.size) throw invalid();
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
    } finally { bytes.fill(0); }
  } finally { await handle.close(); }
}

export async function readEmailImapValidationProfile(path) {
  try {
    const settings = await settingsFrom(path);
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
