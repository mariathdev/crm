import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createEmailImapHistory } from '../../src/db/email/imap-history.js';
import { createEmailImapLeadLinks } from '../../src/db/email/imap-lead-links.js';

const account = { id: '4ed6e8d6-26f6-455d-a9ef-798b278396b3', ownerUserId: 'owner' };
const member = { id: 'owner', permissions: ['email.view', 'leads.edit'] };
const messageId = '21feceed-2be0-4095-aac5-9a1a98916954';
const attachmentId = '1972d00c-da15-43f9-8b2e-e0edadc5ba7f';
const key = randomBytes(32);
const keyProvider = { getActiveKey: () => ({ id: 'test', key }), getKey: () => key };

test('a carteira restringe a lista, a leitura e o download antes da abertura de conteúdo', async () => {
  const history = createEmailImapHistory(keyProvider, { withMessageInTransaction: () => assert.fail('MIME aberto sem acesso') });
  const canReadLead = async contactId => {
    assert.equal(contactId, '41');
    return false;
  };
  const candidate = { id: messageId, linkedContactId: '41' };
  const tx = {
    async query(sql, values) {
      assert.equal(values[0], 'default');
      assert.equal(values[1], account.id);
      if (sql.includes('DISTINCT linked_contact_id')) return { rows: [{ contactId: '41' }] };
      if (sql.includes('count(*)') || sql.includes('WITH candidates')) {
        assert.deepEqual(values[3], []);
        return { rows: sql.includes('count(*)') ? [{ total: 0 }] : [] };
      }
      return { rows: [candidate] };
    }
  };
  assert.deepEqual((await history.page(tx, 'default', account, member, {}, canReadLead)).messages, []);
  assert.equal(await history.detail(tx, 'default', account, member, messageId, canReadLead), null);
  assert.equal(await history.attachment(tx, 'default', account, member, attachmentId, canReadLead), null);
});

test('o vínculo cifrado só abre com a empresa, a mensagem e o contato autenticados', async () => {
  const links = createEmailImapLeadLinks(keyProvider);
  const address = 'email-prova-imap@example.test';
  let row;
  const tx = {
    async query(sql, values) {
      if (sql.includes('INSERT')) {
        const [, , , version, keyId, nonce, tag, ciphertext] = values;
        row = { version, keyId, nonce, tag, ciphertext };
        return { rowCount: 1 };
      }
      return { rows: [row] };
    }
  };
  await links.bind(tx, 'default', messageId, 41, { actorId: member.id, address });
  assert.equal(row.ciphertext.includes(address), false);
  await links.prove(tx, 'default', messageId, 41);
  await assert.rejects(links.prove(tx, 'default', messageId, 42), { code: 'RECORD_ENVELOPE_INVALID' });
  await assert.rejects(links.prove(tx, 'default', attachmentId, 41), { code: 'RECORD_ENVELOPE_INVALID' });
  await assert.rejects(links.prove(tx, 'af2c07d6-ecd0-4534-bf00-3edb31f97aca', messageId, 41), { code: 'RECORD_ENVELOPE_INVALID' });
});
