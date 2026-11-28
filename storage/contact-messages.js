import { isPostgresWorkspaceId, postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';
import { contactIdentifiers, createContactLookup, normalizeContactIdentifier } from './contact-identifiers.js';

const historyPageSize = 80;
const contactLookupPageSize = 50;

function messageDate(createdAt) {
  const time = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString() !== createdAt) {
    throw new TypeError('Informe a data da mensagem em UTC com precisão de milissegundos.');
  }
  return createdAt;
}

function envelopeValues({ version, keyId, nonce, tag, ciphertext }) {
  return [version, keyId, nonce, tag, ciphertext];
}

function envelopeFrom(row, prefix) {
  return {
    version: row[`${prefix}_version`],
    keyId: row[`${prefix}_key_id`],
    nonce: row[`${prefix}_nonce`],
    tag: row[`${prefix}_tag`],
    ciphertext: row[`${prefix}_ciphertext`]
  };
}

function openContact(encryption, workspaceId, contactId, row) {
  return encryption.open({ workspaceId, purpose: 'contact', recordId: contactId }, envelopeFrom(row, 'contact'));
}

async function indexContact(tx, workspaceId, contactId, entries) {
  if (!entries.length) return;
  await tx.query(`
    INSERT INTO crm.contact_identifiers (workspace_id, contact_id, kind, key_id, digest)
    SELECT $1, $2, entry.kind, entry.key_id, entry.digest
      FROM ROWS FROM (pg_catalog.unnest($3::text[]), pg_catalog.unnest($4::text[]),
                      pg_catalog.unnest($5::bytea[])) AS entry(kind, key_id, digest)
    ON CONFLICT DO NOTHING
  `, [workspaceId, contactId, entries.map(entry => entry.kind), entries.map(entry => entry.keyId),
    entries.map(entry => entry.digest)]);
}

const messageMetadataFields = new Set([
  'sourceCreatedAt', 'account', 'channelId', 'rawExternalId', 'senderUserId', 'senderUserName',
  'senderKind', 'receivedKind', 'pipelineId', 'legacyAttachmentId', 'attachmentId',
  'attachmentKind', 'attachmentName', 'attachmentMime'
]);

function prepareMessage(workspaceId, contactId, message) {
  const { direction, createdAt, body, externalId, metadata } = message;
  const recordId = postgresRecordId(message.id);
  if (typeof body !== 'string' || typeof externalId !== 'string') {
    throw new TypeError('Informe os dados da mensagem.');
  }
  if (direction !== 'in' && direction !== 'out') {
    throw new TypeError('Informe a direção da mensagem.');
  }
  if (metadata !== undefined && (!metadata || Object.getPrototypeOf(metadata) !== Object.prototype
    || Object.entries(metadata).some(([field, value]) => !messageMetadataFields.has(field)
      || (value !== null && typeof value !== 'string')))) {
    throw new TypeError('Informe os metadados reconhecidos da conversa.');
  }
  return {
    context: { workspaceId, purpose: 'message', recordId, contactId, direction, createdAt: messageDate(createdAt) },
    content: { body, externalId, ...(metadata !== undefined && { metadata }) }
  };
}

async function insertMessage(tx, context, envelope) {
  const { workspaceId, recordId, contactId, direction, createdAt } = context;
  await tx.query(`
    INSERT INTO crm.messages (
      workspace_id, id, contact_id, direction, created_at, envelope_version, key_id, nonce, tag, ciphertext
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  `, [workspaceId, recordId, contactId, direction, createdAt, ...envelopeValues(envelope)]);
  return { contactId, messageId: recordId };
}

async function openMessage(encryption, workspaceId, contactId, messageId, row) {
  const { direction } = row;
  const createdAt = row.created_at.toISOString();
  const { body, externalId, metadata } = await encryption.open(
    { workspaceId, purpose: 'message', recordId: messageId, contactId, direction, createdAt },
    envelopeFrom(row, 'message')
  );
  return { id: messageId, contactId, direction, createdAt, body, externalId, ...(metadata !== undefined && { metadata }) };
}

async function withPageEncryption(keyProvider, openPage) {
  const keys = new Map();
  const encryption = createRecordEncryption({
    getActiveKey: scope => keyProvider.getActiveKey(scope),
    async getKey(scope) {
      const scopeKey = JSON.stringify([scope.workspaceId, scope.purpose, scope.keyId]);
      if (!keys.has(scopeKey)) {
        const key = await keyProvider.getKey(scope);
        if (Buffer.isBuffer(key) && key.length === 32) keys.set(scopeKey, Buffer.from(key));
      }
      return keys.get(scopeKey);
    }
  });
  try {
    return await openPage(encryption);
  } finally {
    for (const key of keys.values()) key.fill(0);
  }
}

/** O chamador já identificou a empresa e autorizou o acesso ao contato e à mensagem. */
export function createContactMessageRepository({ pool, keyProvider, readLookupKeyIds }) {
  const encryption = createRecordEncryption(keyProvider);
  const lookup = readLookupKeyIds !== undefined
    ? createContactLookup(keyProvider, readLookupKeyIds)
    : null;

  function requireLookup() {
    if (!lookup) throw new Error('Habilite o índice de contatos e configure suas versões de chave.');
    return lookup;
  }

  return {
    async createContactWithMessage(workspaceId, { contact, message }) {
      const { channel, name, address, email = null } = contact;
      const contactId = postgresRecordId(contact.id);
      if ([channel, name, address].some(value => typeof value !== 'string')
        || (email !== null && typeof email !== 'string')) {
        throw new TypeError('Informe os dados do contato.');
      }
      const { context, content } = prepareMessage(workspaceId, contactId, message);
      const contactData = { channel, name, address, email };
      const entries = lookup ? await lookup.toWrite(workspaceId, contactIdentifiers(contactData)) : [];

      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const contactEnvelope = await encryption.seal(
          { workspaceId, purpose: 'contact', recordId: contactId }, contactData
        );
        const messageEnvelope = await encryption.seal(context, content);
        await tx.query(`
          INSERT INTO crm.contacts (workspace_id, id, envelope_version, key_id, nonce, tag, ciphertext)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [workspaceId, contactId, ...envelopeValues(contactEnvelope)]);
        await indexContact(tx, workspaceId, contactId, entries);
        return insertMessage(tx, context, messageEnvelope);
      });
    },

    /** allowedContactIds igual a null indica que o chamador autorizou a carteira inteira. */
    async findContactIdsByIdentifier(workspaceId, { kind, value, allowedContactIds, after = null }) {
      const index = requireLookup();
      if (!isPostgresWorkspaceId(workspaceId) || (allowedContactIds !== null && !Array.isArray(allowedContactIds))) {
        throw new TypeError('Informe a empresa e o escopo de contatos autorizado.');
      }
      const normalized = normalizeContactIdentifier(kind, value);
      const scopedIds = allowedContactIds?.map(postgresRecordId) ?? null;
      const cursor = after === null ? null : postgresRecordId(after);
      if (scopedIds?.length === 0) return { contactIds: [], nextCursor: null };
      const entries = await index.toSearch(workspaceId, { kind, value: normalized });
      const { rows } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        WITH candidates AS (
          SELECT DISTINCT lookup.contact_id
            FROM crm.contact_identifiers lookup
            JOIN ROWS FROM (pg_catalog.unnest($3::text[]), pg_catalog.unnest($4::bytea[])) AS entry(key_id, digest)
              ON entry.key_id = lookup.key_id AND entry.digest = lookup.digest
           WHERE lookup.workspace_id = $1 AND lookup.kind = $2
             AND ($5::bigint[] IS NULL OR lookup.contact_id = ANY($5))
             AND ($6::bigint IS NULL OR lookup.contact_id > $6)
           ORDER BY lookup.contact_id LIMIT ${contactLookupPageSize + 1}
        )
        SELECT c.id, c.envelope_version AS contact_version, c.key_id AS contact_key_id,
               c.nonce AS contact_nonce, c.tag AS contact_tag, c.ciphertext AS contact_ciphertext
          FROM candidates JOIN crm.contacts c ON c.workspace_id = $1 AND c.id = candidates.contact_id
         ORDER BY c.id
      `, [workspaceId, kind, entries.map(entry => entry.keyId), entries.map(entry => entry.digest), scopedIds, cursor]));
      return withPageEncryption(keyProvider, async pageEncryption => {
        const contactIds = [];
        for (const row of rows.slice(0, contactLookupPageSize)) {
          const contact = await openContact(pageEncryption, workspaceId, row.id, row);
          if (!contactIdentifiers(contact).some(item => item.kind === kind && item.value === normalized)) {
            throw Object.assign(new Error('O índice de contato diverge do registro cifrado.'), { code: 'CONTACT_LOOKUP_INVALID' });
          }
          contactIds.push(row.id);
        }
        return { contactIds, nextCursor: rows.length > contactLookupPageSize ? contactIds.at(-1) : null };
      });
    },

    /** Carga inicial e rotação executam um contato autorizado por transação. */
    async reindexContactIdentifiers(workspaceId, contactRef) {
      const index = requireLookup();
      const contactId = postgresRecordId(contactRef);
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows: [row] } = await tx.query(`
          SELECT envelope_version AS contact_version, key_id AS contact_key_id,
                 nonce AS contact_nonce, tag AS contact_tag, ciphertext AS contact_ciphertext
            FROM crm.contacts WHERE workspace_id = $1 AND id = $2 FOR UPDATE
        `, [workspaceId, contactId]);
        if (!row) return null;
        const contact = await openContact(encryption, workspaceId, contactId, row);
        const entries = await index.toWrite(workspaceId, contactIdentifiers(contact));
        await indexContact(tx, workspaceId, contactId, entries);
        return { contactId, identifiers: entries.length };
      });
    },

    async addMessage(workspaceId, contactId, message) {
      if (!isPostgresWorkspaceId(workspaceId)) throw new TypeError('Informe um identificador de empresa válido para a transação.');
      const { context, content } = prepareMessage(workspaceId, postgresRecordId(contactId), message);
      const envelope = await encryption.seal(context, content);
      return withWorkspaceTransaction(pool, workspaceId, tx => insertMessage(tx, context, envelope));
    },

    async countMessages(workspaceId, contactId) {
      const id = postgresRecordId(contactId);
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        SELECT count(*) AS total FROM crm.messages WHERE workspace_id = $1 AND contact_id = $2
      `, [workspaceId, id]));
      return Number(row.total);
    },

    async page(workspaceId, contactId, before) {
      const normalizedContactId = postgresRecordId(contactId);
      const parameters = [workspaceId, normalizedContactId];
      const older = before !== undefined;
      if (older) parameters.push(postgresRecordId(before));
      const { rows } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        SELECT m.id, m.direction, m.created_at, m.envelope_version AS message_version,
               m.key_id AS message_key_id, m.nonce AS message_nonce, m.tag AS message_tag,
               m.ciphertext AS message_ciphertext
          FROM crm.messages m
          ${older ? `JOIN crm.messages anchor ON anchor.workspace_id = m.workspace_id
                      AND anchor.contact_id = m.contact_id AND anchor.id = $3
                      AND (m.created_at, m.id) < (anchor.created_at, anchor.id)` : ''}
         WHERE m.workspace_id = $1 AND m.contact_id = $2
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ${historyPageSize + 1}
      `, parameters));
      return withPageEncryption(keyProvider, async pageEncryption => {
        const messages = [];
        for (const row of rows.slice(0, historyPageSize).reverse()) {
          messages.push(await openMessage(pageEncryption, workspaceId, normalizedContactId, row.id, row));
        }
        return { messages, hasMore: rows.length > historyPageSize };
      });
    },

    async getContactWithMessage(workspaceId, ids) {
      const contactId = postgresRecordId(ids.contactId);
      const messageId = postgresRecordId(ids.messageId);
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        SELECT c.envelope_version AS contact_version, c.key_id AS contact_key_id,
               c.nonce AS contact_nonce, c.tag AS contact_tag, c.ciphertext AS contact_ciphertext,
               m.envelope_version AS message_version, m.key_id AS message_key_id,
               m.nonce AS message_nonce, m.tag AS message_tag, m.ciphertext AS message_ciphertext,
               m.direction, m.created_at
          FROM crm.contacts c
          JOIN crm.messages m ON m.workspace_id = c.workspace_id AND m.contact_id = c.id
         WHERE c.workspace_id = $1 AND c.id = $2 AND m.id = $3
      `, [workspaceId, contactId, messageId]));
      if (!row) return null;

      const { channel, name, address, email } = await openContact(encryption, workspaceId, contactId, row);
      return {
        contact: { id: contactId, channel, name, address, email },
        message: await openMessage(encryption, workspaceId, contactId, messageId, row)
      };
    }
  };
}
