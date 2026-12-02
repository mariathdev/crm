import { isDeepStrictEqual } from 'node:util';
import { checkedContactProfile } from '../../leads/contacts.js';
import { isPostgresWorkspaceId, postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { archiveEnvelopeProof, createRecordEncryption, withBatchRecordEncryption } from '../core/record-encryption.js';
import { contactIdentifiers, createContactLookup, normalizeContactIdentifier } from './identifiers.js';
import { applyImportBatch } from '../import/batches.js';

const historyPageSize = 80;
const contactLookupPageSize = 50;
const responseMetricRows = 2048;
const responseMetricBytes = 8 * 1024 * 1024;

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

const liveProfileColumns = (ciphertext = 'profile.ciphertext') => `profile.revision AS profile_revision,
  profile.envelope_version AS profile_version, profile.key_id AS profile_key_id, profile.nonce AS profile_nonce,
  profile.tag AS profile_tag, ${ciphertext} AS profile_ciphertext`;
const liveProfileJoin = `LEFT JOIN LATERAL (
  SELECT revision,envelope_version,key_id,nonce,tag,ciphertext FROM crm.inbox_contact_profile_history
    WHERE workspace_id=c.workspace_id AND contact_id=c.id ORDER BY revision DESC LIMIT 1
) profile ON true`;
const profileContext = (workspaceId, contactId, revision) => ({
  workspaceId, purpose: 'inbox-contact-profile-history', recordId: JSON.stringify([contactId, String(revision)])
});

async function openLiveContact(encryption, workspaceId, contactId, row) {
  const frozen = await openContact(encryption, workspaceId, contactId, row);
  if (!row.profile_revision) return frozen;
  const { after } = await encryption.open(profileContext(workspaceId, contactId, row.profile_revision), envelopeFrom(row, 'profile'));
  return { ...frozen, ...checkedContactProfile(after, frozen) };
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

function prepareContact(contact) {
  const { channel, name, address, email = null } = contact;
  if ([channel, name, address].some(value => typeof value !== 'string')
    || (email !== null && typeof email !== 'string')) {
    throw new TypeError('Informe os dados do contato.');
  }
  return { contactId: postgresRecordId(contact.id), contactData: { channel, name, address, email } };
}

async function insertContact(tx, workspaceId, contactId, envelope, entries) {
  const result = await tx.query(`
    INSERT INTO crm.contacts (workspace_id, id, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [workspaceId, contactId, ...envelopeValues(envelope)]);
  await indexContact(tx, workspaceId, contactId, entries);
  return result;
}

function contactImportMismatch() {
  return Object.assign(new Error('O destino difere da projeção de contatos aceita.'), { code: 'IMPORT_CONTACTS_MISMATCH' });
}

/** Valida o conteúdo importado fora da transação que gravará um domínio dependente. */
export async function verifyContactImportBatch({ pool, keyProvider }, workspaceId, batch, contactIds, sourceContacts) {
  const ids = [...contactIds];
  const { domain, expectedCount, batchId, manifestSha256, batchNumber, transformVersion } = batch;
  const prepared = sourceContacts?.map(prepareContact);
  if (domain !== 'contatos' || !ids.length || ids.length > 100 || ids.length !== expectedCount
    || (prepared && !isDeepStrictEqual(prepared.map(contact => contact.contactId), ids))) throw contactImportMismatch();

  async function snapshot(tx, lock = false) {
    const { rows } = await tx.query(`
      SELECT c.id::text AS id, c.envelope_version AS contact_version, c.key_id AS contact_key_id,
             c.nonce AS contact_nonce, c.tag AS contact_tag, c.ciphertext AS contact_ciphertext
        FROM crm.contacts c WHERE c.workspace_id = $1 AND c.id = ANY($2::bigint[]) AND EXISTS (
          SELECT 1 FROM crm.import_batches b WHERE b.workspace_id = c.workspace_id AND b.batch_id = $3
            AND b.domain = 'contatos' AND b.manifest_sha256 = $4 AND b.batch_number = $5
            AND b.transform_version = $6 AND b.record_count = $7
        ) ORDER BY c.id ${lock ? 'FOR SHARE OF c' : ''}
    `, [workspaceId, ids, batchId, Buffer.from(manifestSha256, 'hex'), batchNumber, transformVersion, ids.length]);
    if (!isDeepStrictEqual(rows.map(row => row.id), ids)) throw contactImportMismatch();
    return rows;
  }

  const rows = await withWorkspaceTransaction(pool, workspaceId, tx => snapshot(tx));
  await withBatchRecordEncryption(keyProvider, async encryption => {
    for (const [index, row] of rows.entries()) {
      const data = await openContact(encryption, workspaceId, row.id, row);
      if (prepared && !isDeepStrictEqual(data, prepared[index].contactData)) throw contactImportMismatch();
    }
  });
  return {
    async assertUnchanged(tx) {
      if (!isDeepStrictEqual(await snapshot(tx, true), rows)) throw contactImportMismatch();
    },
    envelopeFor(contactId) {
      const row = rows.find(item => item.id === contactId);
      if (!row) throw contactImportMismatch();
      return archiveEnvelopeProof(envelopeFrom(row, 'contact'));
    }
  };
}

function messageImportMismatch() {
  return Object.assign(new Error('O destino difere da página de mensagens aceita.'), { code: 'IMPORT_MESSAGES_MISMATCH' });
}

function messageImportContactMismatch() {
  return Object.assign(new Error('O contato verificado da página ainda não corresponde ao destino.'),
    { code: 'IMPORT_MESSAGE_CONTACT_MISMATCH' });
}

async function messageImportContact(tx, workspaceId, contactId, source, lock = false) {
  const { rows: [contact] } = await tx.query(`
    SELECT c.envelope_version AS contact_version, c.key_id AS contact_key_id,
           c.nonce AS contact_nonce, c.tag AS contact_tag, c.ciphertext AS contact_ciphertext
      FROM crm.contacts c
     WHERE c.workspace_id = $1 AND c.id = $2 AND EXISTS (
       SELECT 1 FROM crm.import_batches b WHERE b.workspace_id = c.workspace_id AND b.domain = 'contatos'
         AND b.manifest_sha256 = $3 AND b.batch_number = $4 AND b.transform_version = 1
     )
    ${lock ? 'FOR SHARE OF c' : ''}
  `, [workspaceId, contactId, Buffer.from(source.planSha256, 'hex'), source.batchNumber]);
  if (!contact) throw messageImportContactMismatch();
  return contact;
}

const messageMetadataFields = new Set([
  'sourceCreatedAt', 'account', 'channelId', 'rawExternalId', 'senderUserId', 'senderUserName',
  'senderKind', 'receivedKind', 'pipelineId', 'legacyAttachmentId', 'attachmentId',
  'attachmentKind', 'attachmentName', 'attachmentMime', 'localWorkflowCommandId', 'campaignIntentId'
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

async function insertMessage(tx, context, envelope, { nativeInbound = false, workflowCommandId = null, campaignIntentId = null } = {}) {
  const { workspaceId, recordId, contactId, direction, createdAt } = context;
  const outbound = workflowCommandId ?? campaignIntentId;
  if ([nativeInbound, workflowCommandId !== null, campaignIntentId !== null].filter(Boolean).length > 1) {
    throw new TypeError('Informe uma única origem para a mensagem.');
  }
  const referenceColumn = nativeInbound ? ', inbox_inbound_id' : workflowCommandId !== null ? ', workflow_run_command_id'
    : campaignIntentId !== null ? ', campaign_intent_id' : '';
  await tx.query(`
    INSERT INTO crm.messages (
      workspace_id, id, contact_id, direction, created_at, envelope_version, key_id, nonce, tag, ciphertext
      ${referenceColumn}
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10${nativeInbound ? ', $2' : outbound !== null ? ', $11' : ''})
  `, [workspaceId, recordId, contactId, direction, createdAt, ...envelopeValues(envelope), ...(outbound !== null ? [outbound] : [])]);
  return { contactId, messageId: recordId };
}

export async function openMessage(encryption, workspaceId, contactId, messageId, row) {
  const { direction } = row;
  const createdAt = row.created_at.toISOString();
  const { body, externalId, metadata } = await encryption.open(
    { workspaceId, purpose: 'message', recordId: messageId, contactId, direction, createdAt },
    envelopeFrom(row, 'message')
  );
  if ((metadata?.localWorkflowCommandId ?? null) !== (row.workflow_run_command_id ?? null)) {
    throw Object.assign(new Error('A mensagem diverge do seu comando de automação.'), { code: 'WORKFLOW_MESSAGE_INVALID' });
  }
  if ((metadata?.campaignIntentId ?? null) !== (row.campaign_intent_id ?? null)) {
    throw Object.assign(new Error('A mensagem diverge da intenção de campanha.'), { code: 'CAMPAIGN_MESSAGE_INVALID' });
  }
  return { id: messageId, contactId, direction, createdAt, body, externalId, ...(metadata !== undefined && { metadata }) };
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

  async function sealedMessage(workspaceId, contactId, message) {
    if (!isPostgresWorkspaceId(workspaceId)) throw new TypeError('Informe um identificador de empresa válido para a transação.');
    const { context, content } = prepareMessage(workspaceId, postgresRecordId(contactId), message);
    return { context, envelope: await encryption.seal(context, content) };
  }

  async function verifyImportedContacts(workspaceId, contacts, ids) {
    const { rows } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
      SELECT c.id::text AS contact_id, c.envelope_version AS contact_version, c.key_id AS contact_key_id,
             c.nonce AS contact_nonce, c.tag AS contact_tag, c.ciphertext AS contact_ciphertext,
             COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(i.kind, i.key_id, pg_catalog.encode(i.digest, 'hex')))
               FILTER (WHERE i.kind IS NOT NULL), '[]'::jsonb) AS identifier_entries
        FROM crm.contacts c LEFT JOIN crm.contact_identifiers i ON i.workspace_id = c.workspace_id AND i.contact_id = c.id
       WHERE c.workspace_id = $1 AND c.id = ANY($2::bigint[])
       GROUP BY c.workspace_id, c.id
    `, [workspaceId, ids]));
    if (rows.length !== contacts.length) throw contactImportMismatch();
    const byId = new Map(rows.map(row => [row.contact_id, row]));
    await withBatchRecordEncryption(keyProvider, async readEncryption => {
      for (const { contactId, contactData } of contacts) {
        const row = byId.get(contactId);
        if (!row || !isDeepStrictEqual(await openContact(readEncryption, workspaceId, contactId, row), contactData)) {
          throw contactImportMismatch();
        }
        const actual = new Set(row.identifier_entries.map(entry => JSON.stringify(entry)));
        const readable = new Set();
        const expected = new Set();
        for (const identity of contactIdentifiers(contactData)) {
          let found = false;
          for (const { keyId, digest } of await lookup.toSearch(workspaceId, identity)) {
            const entry = JSON.stringify([identity.kind, keyId, digest.toString('hex')]);
            readable.add(keyId);
            expected.add(entry);
            if (actual.has(entry)) found = true;
          }
          if (!found) throw contactImportMismatch();
        }
        if ((!readable.size && actual.size) || row.identifier_entries.some(entry =>
          readable.has(entry[1]) && !expected.has(JSON.stringify(entry)))) throw contactImportMismatch();
      }
    });
  }

  async function contactRow(tx, workspaceId, id, lock, maximumBytes) {
    const bounded = maximumBytes !== undefined;
    const bytes = '(pg_catalog.octet_length(c.ciphertext)::bigint + COALESCE(pg_catalog.octet_length(profile.ciphertext), 0))';
    const payload = column => bounded ? `CASE WHEN ${bytes}<=$3 THEN ${column} END` : column;
    const parameters = bounded ? [workspaceId, id, maximumBytes] : [workspaceId, id];
    const { rows: [row] } = await tx.query(`SELECT c.envelope_version AS contact_version, c.key_id AS contact_key_id,
        c.nonce AS contact_nonce, c.tag AS contact_tag, ${payload('c.ciphertext')} AS contact_ciphertext,
        ${liveProfileColumns(payload('profile.ciphertext'))}${bounded ? `, ${bytes} AS bytes` : ''}
      FROM crm.contacts c ${liveProfileJoin} WHERE c.workspace_id=$1 AND c.id=$2
      ${lock ? 'FOR SHARE OF c' : ''}`, parameters);
    if (row && bounded && Number(row.bytes) > maximumBytes) {
      throw Object.assign(new Error('Os contatos excedem o limite de tamanho desta operação.'), { status: 422 });
    }
    return row;
  }

  async function readContactInTransaction(tx, workspaceId, id, { lock = false, maximumBytes, includeProfileRevision = false } = {}) {
    const contactId = postgresRecordId(id);
    const row = await contactRow(tx, workspaceId, contactId, lock, maximumBytes);
    if (!row) return null;
    const { name, channel, address, email } = await openLiveContact(encryption, workspaceId, contactId, row);
    return { id: contactId, name, channel, address, email,
      ...(includeProfileRevision && { profileRevision:row.profile_revision ?? '0' }) };
  }

  async function openHistoryPage(workspaceId, contactId, rows) {
    return withBatchRecordEncryption(keyProvider, async pageEncryption => {
      const messages = [];
      for (const row of rows.slice(0, historyPageSize).reverse()) {
        messages.push(await openMessage(pageEncryption, workspaceId, contactId, row.id, row));
      }
      return { messages, hasMore: rows.length > historyPageSize };
    });
  }

  async function insertPreparedContact(tx, workspaceId, { contactId, contactData }) {
    const entries = lookup ? await lookup.toWrite(workspaceId, contactIdentifiers(contactData)) : [];
    const contactEnvelope = await encryption.seal({ workspaceId, purpose: 'contact', recordId: contactId }, contactData);
    await insertContact(tx, workspaceId, contactId, contactEnvelope, entries);
  }

  return {
    readContactInTransaction,
    createContactInTransaction: (tx, workspaceId, contact) => insertPreparedContact(tx, workspaceId, prepareContact(contact)),
    async updateInboxProfileInTransaction(tx, workspaceId, id, input, actorId) {
      const contactId = postgresRecordId(id);
      await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId, contactId]);
      // Read the profile again after the row lock so concurrent writers see the latest committed revision.
      const row = await contactRow(tx, workspaceId, contactId);
      if (!row) return null;
      const before = await openLiveContact(encryption, workspaceId, contactId, row);
      const profile = checkedContactProfile(input, before);
      if (profile.name === before.name && profile.email === before.email) {
        return { id:contactId, ...before, profileRevision:row.profile_revision ?? '0' };
      }
      const current = { ...before, ...profile };
      const revision = Number(row.profile_revision ?? 0) + 1;
      const audit = await encryption.seal(profileContext(workspaceId, contactId, revision),
        { actorId, at: Date.now(), before: { name: before.name, email: before.email }, after: profile });
      await tx.query(`INSERT INTO crm.inbox_contact_profile_history
        (workspace_id,contact_id,revision,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [workspaceId, contactId, revision, ...envelopeValues(audit)]);
      const identifiers = await requireLookup().toWrite(workspaceId, contactIdentifiers(current).filter(entry => entry.kind === 'email'));
      await tx.query('DELETE FROM crm.inbox_contact_email_index WHERE workspace_id=$1 AND contact_id=$2', [workspaceId, contactId]);
      for (const { keyId, digest } of identifiers) {
        await tx.query(`INSERT INTO crm.inbox_contact_email_index (workspace_id,contact_id,revision,key_id,digest)
          VALUES ($1,$2,$3,$4,$5)`, [workspaceId, contactId, revision, keyId, digest]);
      }
      return { id: contactId, ...current, profileRevision:String(revision) };
    },
    hasInboxProfileChanges(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_contact_profile_history WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
    },
    async latestMessageInTransaction(tx, workspaceId, id, { includeHistory }) {
      const contactId = postgresRecordId(id);
      const envelope = includeHistory ? `,direction,workflow_run_command_id,campaign_intent_id,envelope_version AS message_version,
        key_id AS message_key_id,nonce AS message_nonce,tag AS message_tag,ciphertext AS message_ciphertext` : '';
      const { rows: [row] } = await tx.query(`SELECT m.id::text, m.created_at${envelope}
        FROM crm.messages m WHERE workspace_id=$1 AND contact_id=$2 ORDER BY m.created_at DESC,m.id DESC LIMIT 1`, [workspaceId, contactId]);
      if (!row) return null;
      return includeHistory ? openMessage(encryption, workspaceId, contactId, row.id, row)
        : { id: row.id, createdAt: row.created_at.toISOString() };
    },
    getContact(workspaceId, id) {
      return withWorkspaceTransaction(pool, workspaceId, tx => readContactInTransaction(tx, workspaceId, id));
    },

    async createContactWithMessage(workspaceId, { contact, message }) {
      const prepared = prepareContact(contact);
      const { contactId } = prepared;
      const { context, content } = prepareMessage(workspaceId, contactId, message);

      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const messageEnvelope = await encryption.seal(context, content);
        await insertPreparedContact(tx, workspaceId, prepared);
        return insertMessage(tx, context, messageEnvelope);
      });
    },

    async applyContactImportBatch(workspaceId, { batch, contacts }) {
      const index = requireLookup();
      if (!isPostgresWorkspaceId(workspaceId) || !Array.isArray(contacts) || contacts.length < 1 || contacts.length > 100
        || batch?.domain !== 'contatos' || batch.expectedCount !== contacts.length) {
        throw new TypeError('Informe um lote de contatos reconciliado para a empresa.');
      }
      const prepared = contacts.map(prepareContact);
      const ids = prepared.map(contact => contact.contactId);
      if (new Set(ids).size !== ids.length) throw new TypeError('O lote contém IDs de contato repetidos.');
      const envelopes = [];
      const metadata = { ...batch };
      for (const { contactId, contactData } of prepared) {
        const entries = [];
        for (const identity of contactIdentifiers(contactData)) {
          // O lote só grava índices que o catálogo atual consegue ler.
          const [active] = await index.toSearch(workspaceId, identity);
          entries.push({ kind: identity.kind, ...active });
        }
        const envelope = await encryption.seal({ workspaceId, purpose: 'contact', recordId: contactId }, contactData);
        envelopes.push({ contactId, envelope, entries });
      }
      const checkpoint = await applyImportBatch(pool, workspaceId, metadata, async tx => {
        let written = 0;
        for (const { contactId, envelope, entries } of envelopes) {
          const { rowCount } = await insertContact(tx, workspaceId, contactId, envelope, entries);
          written += rowCount;
        }
        return written;
      });
      if (checkpoint.replayed) await verifyImportedContacts(workspaceId, prepared, ids);
      return checkpoint;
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
        WITH active_identifiers AS (
          SELECT workspace_id,contact_id,kind,key_id,digest FROM crm.contact_identifiers original
            WHERE kind <> 'email' OR NOT EXISTS (SELECT 1 FROM crm.inbox_contact_profile_history change
              WHERE change.workspace_id=original.workspace_id AND change.contact_id=original.contact_id)
          UNION ALL
          SELECT workspace_id,contact_id,'email',key_id,digest FROM crm.inbox_contact_email_index current
            WHERE revision=(SELECT max(revision) FROM crm.inbox_contact_profile_history change
              WHERE change.workspace_id=current.workspace_id AND change.contact_id=current.contact_id)
        ), candidates AS (
          SELECT DISTINCT lookup.contact_id
            FROM active_identifiers lookup
            JOIN ROWS FROM (pg_catalog.unnest($3::text[]), pg_catalog.unnest($4::bytea[])) AS entry(key_id, digest)
              ON entry.key_id = lookup.key_id AND entry.digest = lookup.digest
           WHERE lookup.workspace_id = $1 AND lookup.kind = $2
             AND ($5::bigint[] IS NULL OR lookup.contact_id = ANY($5))
             AND ($6::bigint IS NULL OR lookup.contact_id > $6)
           ORDER BY lookup.contact_id LIMIT ${contactLookupPageSize + 1}
        )
        SELECT c.id, c.envelope_version AS contact_version, c.key_id AS contact_key_id,
               c.nonce AS contact_nonce, c.tag AS contact_tag, c.ciphertext AS contact_ciphertext, ${liveProfileColumns()}
          FROM candidates JOIN crm.contacts c ON c.workspace_id = $1 AND c.id = candidates.contact_id ${liveProfileJoin}
         ORDER BY c.id
      `, [workspaceId, kind, entries.map(entry => entry.keyId), entries.map(entry => entry.digest), scopedIds, cursor]));
      return withBatchRecordEncryption(keyProvider, async pageEncryption => {
        const contactIds = [];
        for (const row of rows.slice(0, contactLookupPageSize)) {
          const contact = await openLiveContact(pageEncryption, workspaceId, row.id, row);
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
      const { context, envelope } = await sealedMessage(workspaceId, contactId, message);
      return withWorkspaceTransaction(pool, workspaceId, tx => insertMessage(tx, context, envelope));
    },

    /** Persist a related message on the transaction that records the confirmed business effect. */
    async addMessageInTransaction(tx, workspaceId, contactId, message) {
      const { context, envelope } = await sealedMessage(workspaceId, contactId, message);
      return insertMessage(tx, context, envelope);
    },

    /** Use only after legacy import is frozen and all live PostgreSQL writers use this allocator. */
    async appendMessageInTransaction(tx, workspaceId, contactId, message, evidence) {
      if (!isPostgresWorkspaceId(workspaceId)) throw new TypeError('Informe um identificador de empresa válido para a transação.');
      await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('crm.messages:' || $1, 0))", [workspaceId]);
      const { rows: [row] } = await tx.query(`
        SELECT m.id::text FROM crm.messages m WHERE m.workspace_id=$1 AND m.id>0 ORDER BY m.id DESC LIMIT 1
      `, [workspaceId]);
      const id = BigInt(row?.id ?? 0) + 1n;
      if (id > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('O identificador da mensagem excede o limite da aplicação.');
      const messageId = id.toString();
      const prepared = typeof message === 'function' ? message(messageId) : message;
      if ((prepared.metadata?.localWorkflowCommandId ?? null) !== (evidence?.workflowCommandId ?? null)) {
        throw new TypeError('Vincule a mensagem ao comando de automação.');
      }
      if ((prepared.metadata?.campaignIntentId ?? null) !== (evidence?.campaignIntentId ?? null)) {
        throw new TypeError('Vincule a mensagem à intenção de campanha.');
      }
      const { context, envelope } = await sealedMessage(workspaceId, contactId, { ...prepared, id: messageId });
      return insertMessage(tx, context, envelope, evidence);
    },

    async applyMessageImportBatch(workspaceId, { batch, contactSource, contact, messages }) {
      if (!isPostgresWorkspaceId(workspaceId) || !Array.isArray(messages) || messages.length < 1 || messages.length > historyPageSize
        || batch?.domain !== 'mensagens' || batch.expectedCount !== messages.length
        || typeof contactSource?.planSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(contactSource.planSha256)
        || !Number.isInteger(contactSource.batchNumber) || contactSource.batchNumber < 1 || contactSource.batchNumber > 2_147_483_647) {
        throw new TypeError('Informe a página de mensagens e o checkpoint dos contatos da empresa.');
      }
      const { contactId, contactData } = prepareContact(contact);
      const source = { ...contactSource };
      const metadata = { ...batch };
      const prepared = messages.map(message => prepareMessage(workspaceId, contactId, structuredClone(message)));
      const ids = prepared.map(message => message.context.recordId);
      if (new Set(ids).size !== ids.length) throw new TypeError('A página contém IDs de mensagem repetidos.');
      const envelopes = [];
      for (const { context, content } of prepared) {
        envelopes.push(await encryption.seal(context, content));
      }

      const origin = await withWorkspaceTransaction(pool, workspaceId, tx => messageImportContact(tx, workspaceId, contactId, source));
      if (!isDeepStrictEqual(await openContact(encryption, workspaceId, contactId, origin), contactData)) {
        throw messageImportContactMismatch();
      }
      async function lockContact(tx) {
        const locked = await messageImportContact(tx, workspaceId, contactId, source, true);
        if (!isDeepStrictEqual(locked, origin)) throw messageImportContactMismatch();
      }
      const checkpoint = await applyImportBatch(pool, workspaceId, metadata, async tx => {
        await lockContact(tx);
        for (const [index, { context }] of prepared.entries()) {
          await insertMessage(tx, context, envelopes[index]);
        }
        const { rows: [count] } = await tx.query(`
          SELECT count(*)::integer AS written FROM crm.messages
           WHERE workspace_id = $1 AND contact_id = $2 AND id = ANY($3::bigint[])
        `, [workspaceId, contactId, ids]);
        return count.written;
      });

      if (checkpoint.replayed) {
        const { rows } = await withWorkspaceTransaction(pool, workspaceId, async tx => {
          await lockContact(tx);
          return tx.query(`
            SELECT id::text AS id, direction, created_at, workflow_run_command_id, campaign_intent_id, envelope_version AS message_version,
                   key_id AS message_key_id, nonce AS message_nonce, tag AS message_tag, ciphertext AS message_ciphertext
              FROM crm.messages WHERE workspace_id = $1 AND contact_id = $2 AND id = ANY($3::bigint[])
          `, [workspaceId, contactId, ids]);
        });
        if (rows.length !== ids.length) throw messageImportMismatch();
        const byId = new Map(rows.map(row => [row.id, row]));
        await withBatchRecordEncryption(keyProvider, async readEncryption => {
          for (const { context, content } of prepared) {
            const { recordId: id, direction, createdAt } = context;
            const row = byId.get(id);
            const expected = { id, contactId, direction, createdAt, ...content };
            if (!row || !isDeepStrictEqual(await openMessage(readEncryption, workspaceId, contactId, id, row), expected)) {
              throw messageImportMismatch();
            }
          }
        });
      }
      return checkpoint;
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
        SELECT m.id, m.direction, m.created_at, m.workflow_run_command_id, m.campaign_intent_id, m.envelope_version AS message_version,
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
      return openHistoryPage(workspaceId, normalizedContactId, rows);
    },
    async boundedHistoryPageInTransaction(tx, workspaceId, id, before, maximumBytes) {
      const contactId = postgresRecordId(id);
      const older = before !== undefined;
      const { rows } = await tx.query(`WITH recent AS MATERIALIZED (
        SELECT message.id,message.created_at,pg_catalog.octet_length(message.ciphertext) AS size,
          row_number() OVER (ORDER BY message.created_at DESC,message.id DESC) AS position
        FROM crm.messages message
        ${older ? `JOIN crm.messages anchor ON anchor.workspace_id=message.workspace_id
          AND anchor.contact_id=message.contact_id AND anchor.id=$4 AND (message.created_at,message.id)<(anchor.created_at,anchor.id)` : ''}
        WHERE message.workspace_id=$1 AND message.contact_id=$2
        ORDER BY message.created_at DESC,message.id DESC LIMIT ${historyPageSize + 1}
      ), checked AS (
        SELECT *, sum(size) FILTER (WHERE position<=${historyPageSize}) OVER () AS bytes FROM recent
      )
      SELECT message.id,message.created_at,message.direction,message.workflow_run_command_id,message.campaign_intent_id,checked.bytes,
        message.envelope_version AS message_version,message.key_id AS message_key_id,message.nonce AS message_nonce,
        message.tag AS message_tag,
        CASE WHEN checked.bytes<=$3 AND checked.position<=${historyPageSize} THEN message.ciphertext END AS message_ciphertext
      FROM checked JOIN crm.messages message ON message.workspace_id=$1 AND message.id=checked.id
      ORDER BY checked.position`, older ? [workspaceId, contactId, maximumBytes, postgresRecordId(before)] : [workspaceId, contactId, maximumBytes]);
      if (rows[0] && Number(rows[0].bytes) > maximumBytes) {
        throw Object.assign(new Error('O histórico excede o limite de tamanho desta operação.'), { status: 422 });
      }
      return openHistoryPage(workspaceId, contactId, rows);
    },

    async timingHistoryInTransaction(tx, workspaceId, id, before, budget) {
      const contactId = postgresRecordId(id);
      const maxRows = budget ? Math.min(budget.rows, responseMetricRows) : responseMetricRows;
      const maxBytes = budget ? Math.min(budget.bytes, responseMetricBytes) : responseMetricBytes;
      const { rows } = await tx.query(`WITH sample AS MATERIALIZED (
        SELECT id,created_at,pg_catalog.octet_length(ciphertext) AS bytes FROM crm.messages
        WHERE workspace_id=$1 AND contact_id=$2 AND created_at<$5::timestamptz
        ORDER BY created_at,id LIMIT $3+1
      ), budget AS (
        SELECT count(*)<=$3 AND sum(bytes)<=$4 AS allowed FROM sample
      )
      SELECT message.id,message.created_at,message.direction,message.workflow_run_command_id,message.campaign_intent_id,budget.allowed,
        message.envelope_version AS message_version,message.key_id AS message_key_id,message.nonce AS message_nonce,
        message.tag AS message_tag,CASE WHEN budget.allowed THEN message.ciphertext END AS message_ciphertext,sample.bytes
      FROM sample CROSS JOIN budget JOIN crm.messages message ON message.workspace_id=$1 AND message.id=sample.id
      ORDER BY sample.created_at,sample.id`, [workspaceId,contactId,maxRows,maxBytes,before]);
      if (rows[0] && !rows[0].allowed) {
        throw Object.assign(new Error('O histórico excede o limite de cálculo deste indicador.'), { status:422 });
      }
      if (budget) {
        budget.rows -= rows.length;
        budget.bytes -= rows.reduce((total, row) => total + row.bytes, 0);
      }
      return withBatchRecordEncryption(keyProvider, async timingEncryption => {
        const projected = [];
        for (const row of rows) {
          const { direction, createdAt, metadata } = await openMessage(timingEncryption, workspaceId, contactId, row.id, row);
          projected.push({
            direction, createdAt, account:metadata?.account, channelId:metadata?.channelId,
            receivedKind:metadata?.receivedKind, senderKind:metadata?.senderKind, senderUserId:metadata?.senderUserId,
            localWorkflowCommandId:metadata?.localWorkflowCommandId, campaignIntentId:metadata?.campaignIntentId
          });
        }
        return projected;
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
               m.direction, m.created_at, m.workflow_run_command_id, m.campaign_intent_id, ${liveProfileColumns()}
          FROM crm.contacts c
          JOIN crm.messages m ON m.workspace_id = c.workspace_id AND m.contact_id = c.id
          ${liveProfileJoin}
         WHERE c.workspace_id = $1 AND c.id = $2 AND m.id = $3
      `, [workspaceId, contactId, messageId]));
      if (!row) return null;

      const { channel, name, address, email } = await openLiveContact(encryption, workspaceId, contactId, row);
      return {
        contact: { id: contactId, channel, name, address, email },
        message: await openMessage(encryption, workspaceId, contactId, messageId, row)
      };
    }
  };
}
