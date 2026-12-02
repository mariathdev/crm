import { RequestError } from '../../http/utils.js';
import { canonicalEmail } from '../inbox/canonical-email.js';
import { isLegacyActorId } from '../import/memberships.js';
import { postgresRecordId } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const scope = (workspaceId, messageId, contactId, createdOriginId) => ({ workspaceId, purpose: 'email-imap-lead-link',
  recordId: JSON.stringify([messageId, postgresRecordId(contactId), ...(createdOriginId ? [createdOriginId] : [])]) });
const invalid = () => Object.assign(new Error('O vínculo da mensagem diverge da ficha do contato.'), { code: 'IMAP_LINK_INVALID' });

export function createEmailImapLeadLinks(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);
  return {
    async prove(tx, workspaceId, messageId, contactId) {
      const { rows: [row] } = await tx.query(`SELECT created_origin_id AS "createdOriginId",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
        FROM crm.email_imap_lead_links WHERE workspace_id=$1 AND message_id=$2 AND contact_id=$3`,
      [workspaceId, messageId, postgresRecordId(contactId)]);
      if (!row || (row.createdOriginId && row.createdOriginId!==messageId)) throw invalid();
      const { actorId, address, sealedAt } = await encryption.open(scope(workspaceId, messageId, contactId, row.createdOriginId), row) ?? {};
      if (!isLegacyActorId(actorId) || !address || canonicalEmail(address) !== address || !Number.isSafeInteger(sealedAt)) throw invalid();
      return { address };
    },
    async bind(tx, workspaceId, messageId, contactId, { actorId, address, createdContact = false }) {
      if (!isLegacyActorId(actorId) || !address || canonicalEmail(address) !== address) throw invalid();
      const createdOriginId = createdContact ? messageId : null;
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(scope(workspaceId, messageId, contactId, createdOriginId), {
        actorId, address, sealedAt: Date.now()
      });
      const { rowCount } = await tx.query(`INSERT INTO crm.email_imap_lead_links
        (workspace_id,message_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext,created_origin_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (workspace_id,message_id) DO NOTHING`,
      [workspaceId, messageId, postgresRecordId(contactId), version, keyId, nonce, tag, ciphertext, createdOriginId]);
      if (rowCount !== 1) throw new RequestError(409, 'O vínculo mudou. Atualize a mensagem.');
    }
  };
}
