import { isDeepStrictEqual } from 'node:util';
import { postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;
const keyIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const invalid = () => Object.assign(new Error('O vínculo cifrado entre e-mail e contato diverge do arquivo aceito.'),
  { code: 'EMAIL_CONTACT_AUTHORITY_INVALID' });

function validateProof(proof) {
  if (!Array.isArray(proof) || proof.length !== 3 || !Number.isSafeInteger(proof[0]) || proof[0] < 1
    || typeof proof[1] !== 'string' || !keyIdPattern.test(proof[1])
    || typeof proof[2] !== 'string' || !sha256.test(proof[2])) throw invalid();
  return [...proof];
}

function context(workspaceId, batchId) {
  if (typeof batchId !== 'string' || !uuid.test(batchId)) throw invalid();
  return { workspaceId, purpose: 'email-contact-authority', recordId: batchId };
}

function binding({ contactId, contactProof, contactCheckpoint, messageProof } = {}) {
  if (!Array.isArray(contactCheckpoint) || contactCheckpoint.length !== 6) throw invalid();
  const [batchId, domain, number, version, manifest, count] = contactCheckpoint;
  if (typeof batchId !== 'string' || !uuid.test(batchId) || domain !== 'contatos'
    || ![number, version, count].every(value => Number.isInteger(value) && value > 0 && value <= 2147483647)
    || typeof manifest !== 'string' || !sha256.test(manifest)) throw invalid();
  const id = postgresRecordId(contactId);
  if (id === '0' || id.startsWith('-')) throw invalid();
  return { contactId: id, contactProof: validateProof(contactProof), contactCheckpoint: [...contactCheckpoint],
    messageProof: validateProof(messageProof) };
}

const storedContactProof = (tx, workspaceId, { contactId, contactProof, contactCheckpoint }) => tx.query(`
  SELECT 1 FROM crm.contacts contact JOIN crm.import_batches checkpoint
    ON checkpoint.workspace_id=contact.workspace_id AND checkpoint.batch_id=$3
  WHERE contact.workspace_id=$1 AND contact.id=$2
    AND checkpoint.domain=$4 AND checkpoint.batch_number=$5 AND checkpoint.transform_version=$6
    AND checkpoint.manifest_sha256=pg_catalog.decode($7,'hex') AND checkpoint.record_count=$8
    AND contact.envelope_version=$9 AND contact.key_id=$10
    AND pg_catalog.sha256(contact.nonce || contact.tag || contact.ciphertext)=pg_catalog.decode($11,'hex')
`, [workspaceId, contactId, ...contactCheckpoint, ...contactProof]);

async function readEnvelope(tx, workspaceId, batchId) {
  const { rows: [row] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
    FROM crm.email_contact_authority WHERE workspace_id=$1 AND message_batch_id=$2`, [workspaceId, batchId]);
  return row;
}

export function createEmailContactAuthority(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);
  async function assertContactInTransaction(tx, workspaceId, proven) {
    if ((await storedContactProof(tx, workspaceId, proven)).rowCount !== 1) throw invalid();
  }
  return {
    assertContactInTransaction,
    async open(workspaceId, batchId, envelope) {
      return binding(await encryption.open(context(workspaceId, batchId), envelope));
    },
    async record(pool, workspaceId, { messageBatchId, ...input }) {
      const aad = context(workspaceId, messageBatchId);
      const proven = binding(input);
      const transact = use => withWorkspaceTransaction(pool, workspaceId, use);
      const read = () => transact(tx => readEnvelope(tx, workspaceId, messageBatchId));
      const verify = async envelope => {
        if (!envelope || !isDeepStrictEqual(binding(await encryption.open(aad, envelope)), proven)) throw invalid();
      };
      const previous = await read();
      if (previous) await verify(previous);
      const sealed = previous ?? await encryption.seal(aad, proven);
      if (!previous) await verify(sealed);
      const { version, keyId, nonce, tag, ciphertext } = sealed;
      const inserted = await transact(async tx => {
        await assertContactInTransaction(tx, workspaceId, proven);
        const { rowCount } = await tx.query(`SELECT 1 FROM crm.email_messages WHERE workspace_id=$1 AND batch_id=$2
          AND lead_state='candidate' AND envelope_version=$3 AND key_id=$4
          AND pg_catalog.sha256(nonce || tag || ciphertext)=pg_catalog.decode($5,'hex')`,
        [workspaceId, messageBatchId, ...proven.messageProof]);
        if (rowCount !== 1) throw invalid();
        if (previous) {
          if (!isDeepStrictEqual(await readEnvelope(tx, workspaceId, messageBatchId), previous)) throw invalid();
          return false;
        }
        return (await tx.query(`INSERT INTO crm.email_contact_authority
          (workspace_id,message_batch_id,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT (workspace_id,message_batch_id) DO NOTHING`, [workspaceId, messageBatchId, version, keyId, nonce, tag, ciphertext])).rowCount === 1;
      });
      if (!previous && !inserted) await verify(await read());
      return { replayed: !inserted };
    }
  };
}
