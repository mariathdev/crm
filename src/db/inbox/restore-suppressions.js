import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { createInboxContactAddresses } from './contact-addresses.js';
import { createRecordEncryption } from '../core/record-encryption.js';
import { isPostgresWorkspaceId, postgresRecordId } from '../core/postgres.js';

const kind = 'contact-restore-suppression-v1';
const envelopeFields = ['ciphertext', 'contactId', 'keyId', 'kind', 'nonce', 'tag', 'version', 'workspaceId'];
const invalid = () => Object.assign(new Error('A prova de supress\u00e3o da c\u00f3pia diverge do contato.'), { code: 'INBOX_RESTORE_SUPPRESSION_INVALID' });
const context = (workspaceId, contactId) => ({ workspaceId, purpose: kind, recordId: contactId });
const bytes = (value, length) => {
  if (typeof value !== 'string' || value.length > (length ?? 512) * 2) throw invalid();
  const result = Buffer.from(value, 'base64url');
  if (result.toString('base64url') !== value || (length ? result.length !== length : result.length < 2 || result.length > 512)) throw invalid();
  return result;
};

export async function writePrivateRestoredSuppression(path, proof) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) throw invalid();
  const parent = dirname(path);
  const info = await lstat(parent);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || await realpath(parent) !== parent) throw invalid();
  const privateDirectory = await open(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try {
    const file = await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try {
      await file.writeFile(JSON.stringify(proof)+'\n');
      await file.sync();
    } finally { await file.close(); }
    await privateDirectory.sync();
  } finally { await privateDirectory.close(); }
}

export function createInboxRestoreSuppressions(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);
  const { addressProof } = createInboxContactAddresses(keyProvider);
  async function read(tx,workspaceId,contactId) {
    const { rows: [row] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_restore_suppressions WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, contactId]);
    return row;
  }

  async function verify(tx, workspaceId, contactId, envelope) {
    const coordinate = await addressProof(tx, workspaceId, contactId);
    if (!coordinate) throw invalid();
    const proof = await encryption.open(context(workspaceId,contactId),envelope);
    if (!proof || Object.keys(proof).length !== 3 || proof.suppressed !== true || proof.lookupKeyId !== coordinate.lookupKeyId
      || proof.digest !== coordinate.digest) throw invalid();
  }

  return {
    async has(tx,workspaceId) {
      const { rowCount }=await tx.query('SELECT 1 FROM crm.inbox_restore_suppressions WHERE workspace_id=$1 LIMIT 1',[workspaceId]);
      return rowCount===1;
    },
    async verifyRestored(tx,workspaceId) {
      let after='0';
      for(;;) {
        const { rows }=await tx.query(`SELECT contact_id::text AS "contactId",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
          FROM crm.inbox_restore_suppressions WHERE workspace_id=$1 AND contact_id>$2 ORDER BY contact_id LIMIT 64`,[workspaceId,after]);
        for(const row of rows)await verify(tx,workspaceId,row.contactId,row);
        if(rows.length<64)return;
        after=rows.at(-1).contactId;
      }
    },
    async active(tx, workspaceId, id) {
      const contactId = postgresRecordId(id);
      const saved = await read(tx,workspaceId,contactId);
      if (!saved) return false;
      await verify(tx,workspaceId,contactId,saved);
      return true;
    },
    async capture(tx, workspaceId, id, readAuthority) {
      const contactId = postgresRecordId(id);
      if (BigInt(contactId)<=0n) throw invalid();
      const coordinate = await addressProof(tx,workspaceId,contactId);
      if (!coordinate || !(await readAuthority(tx,workspaceId,contactId))?.suppressed) throw invalid();
      const { version,keyId,nonce,tag,ciphertext } = await encryption.seal(context(workspaceId,contactId),
        { ...coordinate,suppressed:true });
      return { kind,workspaceId,contactId,version,keyId,nonce:nonce.toString('base64url'),
        tag:tag.toString('base64url'),ciphertext:ciphertext.toString('base64url') };
    },
    async apply(tx, workspaceId, input) {
      if (!input || Object.keys(input).sort().join() !== envelopeFields.join() || input.kind !== kind
        || !isPostgresWorkspaceId(workspaceId) || input.workspaceId !== workspaceId || input.version !== 1
        || typeof input.contactId !== 'string' || !/^[1-9]\d{0,18}$/.test(input.contactId)
        || typeof input.keyId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.keyId)) throw invalid();
      const contactId = postgresRecordId(input.contactId);
      const { version,keyId } = input;
      const nonce = bytes(input.nonce,12), tag = bytes(input.tag,16), ciphertext = bytes(input.ciphertext);
      await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId,contactId]);
      await verify(tx,workspaceId,contactId,{version,keyId,nonce,tag,ciphertext});
      const result = await tx.query(`INSERT INTO crm.inbox_restore_suppressions
        (workspace_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(workspace_id,contact_id) DO NOTHING`,[workspaceId,contactId,version,keyId,nonce,tag,ciphertext]);
      if (!result.rowCount) await verify(tx,workspaceId,contactId,await read(tx,workspaceId,contactId));
      return result.rowCount === 1;
    }
  };
}
