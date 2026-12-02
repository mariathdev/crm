import { allPermissions } from '../../auth/permissions.js';
import { passwordHash } from '../../auth/index.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';

const shape = ['createdAt', 'password', 'salt'];
const invalid = () => Object.assign(new Error('O registro privado de primeiro acesso não confere.'), { code: 'VPS_VALIDATION_OWNER_INVALID' });
const domain = 'vps-validacao-primeiro-acesso';
const unexpected = () => Object.assign(new Error('O destino contém dados ou uma inicialização diferente.'), { code: 'VPS_VALIDATION_DESTINATION_NOT_EMPTY' });

export async function readVpsValidationSeed(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw invalid();
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const file = await handle.stat();
    if (!file.isFile() || file.nlink !== 1 || file.size < 1 || file.size > 1024
      || file.uid !== process.getuid() || (file.mode & 0o077)) throw invalid();
    const source = Buffer.alloc(file.size + 1);
    try {
      const { bytesRead } = await handle.read(source, 0, source.length, 0);
      if (bytesRead !== file.size) throw invalid();
      return JSON.parse(source.toString('utf8', 0, bytesRead));
    } finally { source.fill(0); }
  } catch { throw invalid(); }
  finally { await handle?.close(); }
}

export function vpsValidationIdentity(ownerEmail, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join() !== shape.join()) throw invalid();
  const { createdAt, password, salt } = input;
  if (typeof ownerEmail !== 'string' || ownerEmail !== ownerEmail.toLowerCase()
    || !Number.isSafeInteger(createdAt) || createdAt < 1 || createdAt > 8640000000000000
    || typeof password !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(password)
    || typeof salt !== 'string' || !/^[a-f0-9]{32}$/.test(salt)) throw invalid();

  const workspaceId = 'default';
  const userId = 'owner';
  const name = 'Administrador';
  return {
    workspaces: [{ id: workspaceId, name: 'Homologação Follow Leadz', createdAt }],
    users: [{ id: userId, email: ownerEmail, name, salt, passwordHash: passwordHash(password, salt), globalRole: 'owner', active: true }],
    memberships: [{ workspaceId, userId, name, role: 'admin', jobRole: 'administrador', permissions: allPermissions,
      permissionRevision: 1, createdAt, active: true, protectedOwner: true }]
  };
}

export async function assertEmptyValidationWorkspace(tx, workspaceId) {
  await tx.query("SELECT pg_catalog.set_config('crm.workspace_id',$1,true)", [workspaceId]);
  const { rows: [row] } = await tx.query(`SELECT EXISTS (SELECT FROM crm.import_batches WHERE workspace_id=$1)
    OR EXISTS (SELECT FROM crm.workspace_records WHERE workspace_id=$1)
    OR EXISTS (SELECT FROM crm.contacts WHERE workspace_id=$1)
    OR EXISTS (SELECT FROM crm.send_intents WHERE workspace_id=$1)
    OR EXISTS (SELECT FROM crm.email_mailboxes WHERE workspace_id=$1)
    OR EXISTS (SELECT FROM crm.workflow_definitions WHERE workspace_id=$1)
    OR EXISTS (SELECT FROM crm.calendar_settings WHERE workspace_id=$1)
    OR EXISTS (SELECT FROM crm.operation_tasks WHERE workspace_id=$1) AS occupied`, [workspaceId]);
  if (row.occupied) throw unexpected();
}

export async function confirmValidationProvision(tx, { id, createdAt }, replayed) {
  const identity = ['follow-leadz.crm.vps-validation', id, createdAt, 1];
  const batch = { batchId: deterministicImportBatchId(identity), domain, batchNumber: 1, transformVersion: 1, expectedCount: 0,
    manifestSha256: createHash('sha256').update(JSON.stringify(identity)).digest('hex') };
  const result = await applyImportBatchInTransaction(tx, id, batch, () => {
    if (replayed) throw unexpected();
    return 0;
  });
  if (result.replayed !== replayed) throw unexpected();
}
