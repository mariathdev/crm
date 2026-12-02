import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { emailImapCursorContext, verifyEmailImapRestore } from '../../src/db/email/imap-receipt-proof.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';

async function fixture(entries, { mailboxBound = false } = {}) {
  const key = randomBytes(32);
  const encryption = createRecordEncryption({ getActiveKey: () => ({ id: 'test', key }), getKey: () => key });
  const accountId = '4ed6e8d6-26f6-455d-a9ef-798b278396b3';
  const workspaceId = 'default';
  const rows = [];
  const uidsByGeneration = new Map();
  for (const { uidValidity, lastUid, active, evidence, uids } of entries) {
    const envelope = await encryption.seal(emailImapCursorContext(workspaceId, accountId, uidValidity),
      { uidValidity, lastUid, active, ...(evidence && { evidence }) });
    rows.push({ accountId, uidValidity, lastUid, active, ...envelope });
    uidsByGeneration.set(uidValidity, uids);
  }
  const tx = {
    async query(sql, values) {
      assert.equal(values[0], workspaceId);
      if (sql.includes('AS broken')) {
        const active = rows.filter(row => row.active);
        const broken = (mailboxBound || rows.length > 0) && (active.length !== 1 || active[0] !== rows.at(-1));
        return { rows: [{ broken }] };
      }
      if (sql.includes('FROM crm.email_imap_cursors')) return { rows };
      assert.equal(values[1], accountId);
      const uids = uidsByGeneration.get(values[2]);
      return { rows: [{ lastReceived: uids.at(-1) ?? null, covered: uids.filter(uid => uid > values[3]).length }] };
    }
  };
  return { rows, verify: () => verifyEmailImapRestore(tx, encryption, workspaceId) };
}

test('a restauração separa as gerações completas, parciais e anteriores à prova de IMAP', async () => {
  const { verify } = await fixture([
    { uidValidity: 39, lastUid: 3, active: false, uids: [1, 3] },
    { uidValidity: 40, lastUid: 7, active: false, uids: [1, 7], evidence: { afterUid: 4, received: 1 } },
    { uidValidity: 41, lastUid: 8, active: true, uids: [1, 8], evidence: { afterUid: 0, received: 2 } }
  ]);
  assert.deepEqual(await verify(), { verifiedGenerations: 1, partialGenerations: 1, earlierGenerations: 1, verifiedMessages: 3 });
});

test('a restauração recusa mensagem ausente abaixo do cursor e escrita posterior ao limite', async () => {
  const { verify } = await fixture([
    { uidValidity: 41, lastUid: 5, active: true, uids: [5], evidence: { afterUid: 0, received: 2 } }
  ]);
  await assert.rejects(verify(), { code: 'IMAP_RESTORE_INCOMPLETE' });
  const divergent = await fixture([
    { uidValidity: 41, lastUid: 3, active: true, uids: [4], evidence: { afterUid: 0, received: 1 } }
  ]);
  await assert.rejects(divergent.verify(), { code: 'IMAP_RESTORE_INCOMPLETE' });
});

test('a restauração recusa metadados divergentes e o total adulterado na cifra', async () => {
  const { rows, verify } = await fixture([
    { uidValidity: 41, lastUid: 6, active: true, uids: [6], evidence: { afterUid: 0, received: 1 } }
  ]);
  rows[0].active = false;
  await assert.rejects(verify(), { code: 'IMAP_RESTORE_INCOMPLETE' });
  rows[0].active = true;
  rows[0].ciphertext[0] ^= 1;
  await assert.rejects(verify(), { code: 'RECORD_ENVELOPE_INVALID' });
});

test('a restauração recusa a caixa vinculada sem sua geração ativa', async () => {
  const { verify } = await fixture([], { mailboxBound: true });
  await assert.rejects(verify(), { code: 'IMAP_RESTORE_INCOMPLETE' });
  const retired = await fixture([{ uidValidity: 40, lastUid: 2, active: false, uids: [] }]);
  await assert.rejects(retired.verify(), { code: 'IMAP_RESTORE_INCOMPLETE' });
});
