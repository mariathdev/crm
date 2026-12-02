import { isDeepStrictEqual } from 'node:util';

const maxUid = 4_294_967_295;
const invalid = () => Object.assign(new Error('O recebimento IMAP diverge do cursor autenticado.'), { code: 'IMAP_RESTORE_INCOMPLETE' });
const columns = 'envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext';
export const emailImapCursorContext = (workspaceId, accountId, uidValidity) => ({
  workspaceId, purpose: 'email-imap-cursor', recordId: JSON.stringify([accountId, 'INBOX', uidValidity])
});

export async function readEmailImapCursorProof(encryption, workspaceId, row) {
  const { accountId, active } = row;
  const uidValidity = Number(row.uidValidity), lastUid = Number(row.lastUid);
  const scope = { uidValidity, lastUid, active };
  const proof = await encryption.open(emailImapCursorContext(workspaceId, accountId, uidValidity), row);
  const evidence = proof?.evidence;
  const expected = evidence === undefined ? scope : { ...scope, evidence: { afterUid: evidence?.afterUid, received: evidence?.received } };
  if (!isDeepStrictEqual(proof, expected) || !Number.isInteger(uidValidity) || uidValidity < 1 || uidValidity > maxUid
    || !Number.isInteger(lastUid) || lastUid < 0 || lastUid > maxUid || typeof active !== 'boolean') throw invalid();
  if (evidence !== undefined && (!Number.isInteger(evidence.afterUid) || evidence.afterUid < 0 || evidence.afterUid > lastUid
    || !Number.isInteger(evidence.received) || evidence.received < 0 || evidence.received > lastUid - evidence.afterUid)) throw invalid();
  return proof;
}

export async function verifyEmailImapRestore(tx, encryption, workspaceId) {
  const report = { verifiedGenerations: 0, partialGenerations: 0, earlierGenerations: 0, verifiedMessages: 0 };
  const { rows: [{ broken }] } = await tx.query(`SELECT EXISTS (
    SELECT 1 FROM crm.email_imap_cursors WHERE workspace_id=$1 GROUP BY account_id
    HAVING count(*) FILTER (WHERE active) <> 1 OR max(uid_validity) FILTER (WHERE active) <> max(uid_validity)
  ) OR EXISTS (
    SELECT 1 FROM crm.email_imap_mailboxes mailbox WHERE mailbox.workspace_id=$1 AND NOT EXISTS (
      SELECT 1 FROM crm.email_imap_cursors cursor WHERE cursor.workspace_id=mailbox.workspace_id
        AND cursor.account_id=mailbox.account_id AND cursor.active
    )
  ) AS broken`, [workspaceId]);
  if (broken) throw invalid();
  let accountId = null, uidValidity = 0;
  for (;;) {
    const { rows } = await tx.query(`SELECT account_id AS "accountId",uid_validity AS "uidValidity",last_uid AS "lastUid",active,${columns}
      FROM crm.email_imap_cursors WHERE workspace_id=$1
        AND ($2::uuid IS NULL OR (account_id,uid_validity) > ($2::uuid,$3::bigint))
      ORDER BY account_id,uid_validity LIMIT 64`, [workspaceId, accountId, uidValidity]);
    for (const row of rows) {
      const proof = await readEmailImapCursorProof(encryption, workspaceId, row);
      const { evidence, lastUid } = proof;
      const { rows: [counts] } = await tx.query(`SELECT
        (SELECT max(uid) FROM crm.email_imap_received WHERE workspace_id=$1 AND account_id=$2 AND uid_validity=$3) AS "lastReceived",
        (SELECT count(*) FROM crm.email_imap_received WHERE workspace_id=$1 AND account_id=$2 AND uid_validity=$3 AND uid>$4) AS covered`,
      [workspaceId, row.accountId, row.uidValidity, evidence?.afterUid ?? 0]);
      if (Number(counts.lastReceived) > lastUid || (evidence && Number(counts.covered) !== evidence.received)) throw invalid();
      if (!evidence) report.earlierGenerations += 1;
      else {
        if (evidence.afterUid === 0) report.verifiedGenerations += 1;
        else report.partialGenerations += 1;
        report.verifiedMessages += evidence.received;
      }
      accountId = row.accountId;
      uidValidity = row.uidValidity;
    }
    if (rows.length < 64) return report;
  }
}
