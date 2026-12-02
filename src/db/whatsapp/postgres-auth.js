import { randomUUID } from 'node:crypto';
import { BufferJSON, initAuthCreds, proto } from 'baileys';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption, withPinnedImportKey } from '../core/record-encryption.js';
import { whatsappInboundBatchSize, whatsappSessionAccount } from './inbound-receipts.js';

const channelKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const keyCategory = /^[a-z][a-z0-9-]{0,63}$/;
const maxLabelLength = 512;
const maxValueBytes = 262144;
const maxBatch = 512;
const maxSessionKeys = 100000;
const maxBatchBytes = 4194304;
const credentialPurpose = 'whatsapp-session-credentials';
const keyPurpose = 'whatsapp-session-key';
const lookupPurpose = 'whatsapp-session-key-index';

const envelopeColumns = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const sessionColumns = `${envelopeColumns}, channel_id AS "channelId", generation, owner_id AS "ownerId",
  restore_paused AS "restorePaused", key_count AS "keyCount",
  lookup_key_id AS "lookupKeyId", lookup_tag AS "lookupTag"`;
const invalid = () => Object.assign(new Error('Material da sessão de WhatsApp inválido.'), { code: 'WHATSAPP_SESSION_INVALID' });
const restoreHeld = () => Object.assign(new Error('Confirme a retomada da sessão restaurada.'), { code: 'WHATSAPP_SESSION_RESTORE_HELD' });
const stale = () => Object.assign(new Error('A sessão de WhatsApp perdeu a autorização.'), { code: 'WHATSAPP_SESSION_STALE' });

const coordinate = (workspaceId, channelId, generation, purpose, recordId) =>
  ({ workspaceId, purpose, recordId, messageId: channelId, objectVersion: generation });
const credentialsContext = (workspaceId, channelId, generation, count) =>
  coordinate(workspaceId, channelId, generation, credentialPurpose, 'credentials:' + count);
const keyIndex = (digest, workspaceId, channelId, generation, type, id) => digest([workspaceId, channelId, generation, type, id]);
const envelopeValues = data => [data.version, data.keyId, data.nonce, data.tag, data.ciphertext];

function assertCategory(type) {
  if (typeof type !== 'string' || !keyCategory.test(type)) throw invalid();
}
function assertKey(id) {
  if (typeof id !== 'string' || !id.length || id.length > maxLabelLength || !id.isWellFormed() || id.includes('\0')) throw invalid();
}
function pairedAccount(creds) {
  const account = creds.account && proto.ADVSignedDeviceIdentity.fromObject(creds.account);
  if (account?.accountSignatureKey?.length !== 32 || account.accountSignature?.length !== 64 ||
    account.deviceSignature?.length !== 64 || !account.details?.length || !creds.signalIdentities?.length) return null;
  return whatsappSessionAccount(creds.me?.id);
}

function serialize(value) {
  if (!value || typeof value !== 'object') throw invalid();
  const bytes = Buffer.from(JSON.stringify(value, BufferJSON.replacer));
  if (!bytes.length || bytes.length > maxValueBytes) {
    bytes.fill(0);
    throw invalid();
  }
  return bytes;
}

async function openValue(encryption, context, envelope) {
  const bytes = await encryption.openBytes(context, envelope);
  try {
    const value = JSON.parse(bytes.toString('utf8'), BufferJSON.reviver);
    if (!value || typeof value !== 'object') throw invalid();
    return value;
  } finally { bytes.fill(0); }
}

function captureChanges(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid();
  const records = [];
  let size = 0;
  try {
    for (const [type, entries] of Object.entries(data)) {
      assertCategory(type);
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw invalid();
      for (const [id, value] of Object.entries(entries)) {
        assertKey(id);
        if (records.length >= maxBatch) throw invalid();
        const bytes = value == null ? null : serialize({ type, id, value });
        records.push({ type, id, bytes });
        size += bytes?.length ?? 0;
        if (size > maxBatchBytes) throw invalid();
      }
    }
    return records;
  } catch (error) {
    for (const { bytes } of records) bytes?.fill(0);
    throw error;
  }
}

export function createPostgresWhatsAppAuth({ pool, keyProvider, requireChannel, receiveInbound }) {
  if (typeof requireChannel !== 'function') throw new TypeError('Informe a autorização dos canais.');
  const pinLookup = (workspaceId, channelId, generation, row, operation) =>
    withPinnedImportKey(keyProvider, { workspaceId, purpose: lookupPurpose },
      row ? { id: row.lookupKeyId, verificationTag: row.lookupTag } : null,
      ['follow-leadz.crm.whatsapp-session', 1, workspaceId, channelId, generation], operation);

  function readSession(tx, workspaceId, channelId) {
    return tx.query(`SELECT ${sessionColumns} FROM crm.whatsapp_session_state WHERE workspace_id=$1 AND channel_id=$2 FOR UPDATE`,
      [workspaceId, channelId]).then(result => result.rows[0]);
  }

  async function open(workspaceId, channelId, { fresh = false, resumeRestored = false } = {}) {
    if (typeof channelId !== 'string' || !channelKey.test(channelId) || typeof fresh !== 'boolean' ||
      typeof resumeRestored !== 'boolean') throw invalid();
    const ownerId = randomUUID();
    const { generation, creds } = await withWorkspaceTransaction(pool, workspaceId, async tx => {
      await requireChannel(tx, workspaceId, channelId);
      const row = await readSession(tx, workspaceId, channelId);
      if (row?.restorePaused && !resumeRestored) throw restoreHeld();
      const generation = row && !fresh ? row.generation : randomUUID();
      const context = credentialsContext(workspaceId, channelId, generation, fresh ? 0 : row?.keyCount ?? 0);
      const creds = await withBatchRecordEncryption(keyProvider, async encryption => {
        if (row && !fresh) {
          await pinLookup(workspaceId, channelId, generation, row, () => {});
          const saved = await openValue(encryption, context, row);
          await tx.query('UPDATE crm.whatsapp_session_state SET owner_id=$3, restore_paused=false WHERE workspace_id=$1 AND channel_id=$2',
            [workspaceId, channelId, ownerId]);
          return saved;
        }
        const initialized = initAuthCreds();
        const bytes = serialize(initialized);
        try {
          const data = await encryption.sealBytes(context, bytes);
          const lookup = await pinLookup(workspaceId, channelId, generation, null, ({ pin }) => pin);
          if (row) await tx.query('DELETE FROM crm.whatsapp_session_keys WHERE workspace_id=$1 AND channel_id=$2 AND generation=$3',
            [workspaceId, channelId, row.generation]);
          await tx.query(`INSERT INTO crm.whatsapp_session_state (workspace_id,channel_id,generation,owner_id,lookup_key_id,lookup_tag,
            envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
            ON CONFLICT (workspace_id,channel_id) DO UPDATE SET generation=EXCLUDED.generation, owner_id=EXCLUDED.owner_id,
              restore_paused=false,key_count=0,lookup_key_id=EXCLUDED.lookup_key_id,lookup_tag=EXCLUDED.lookup_tag,
              envelope_version=EXCLUDED.envelope_version,
              key_id=EXCLUDED.key_id,nonce=EXCLUDED.nonce,tag=EXCLUDED.tag,ciphertext=EXCLUDED.ciphertext`,
          [workspaceId, channelId, generation, ownerId, lookup.id, lookup.verificationTag, ...envelopeValues(data)]);
          return initialized;
        } finally { bytes.fill(0); }
      });
      return { generation, creds };
    });

    const keyContext = digest => coordinate(workspaceId, channelId, generation, keyPurpose, digest);
    const scope = [workspaceId, channelId, generation];
    const withCurrent = operation => withWorkspaceTransaction(pool, workspaceId, async tx => {
      const row = await readSession(tx, workspaceId, channelId);
      if (!row || row.generation !== generation || row.ownerId !== ownerId) throw stale();
      await requireChannel(tx, workspaceId, channelId);
      return operation(tx, row);
    });
    const withLookup = operation => withCurrent((tx, row) =>
      pinLookup(workspaceId, channelId, generation, row, ({ digest }) =>
        withBatchRecordEncryption(keyProvider, encryption =>
          operation(tx, encryption, (type, id) => keyIndex(digest, ...scope, type, id), row))));

    async function get(type, ids) {
      assertCategory(type);
      if (!Array.isArray(ids) || ids.length > maxBatch) throw invalid();
      const requested = [...new Set(ids)];
      for (const id of requested) assertKey(id);
      return withLookup(async (tx, encryption, digest) => {
        const wanted = new Map(requested.map(id => [digest(type, id), id]));
        const filters = [...scope, [...wanted.keys()]];
        const requestedKeys = 'FROM crm.whatsapp_session_keys WHERE workspace_id=$1 AND channel_id=$2 AND generation=$3 AND lookup_digest=ANY($4::text[])';
        const { rows: [size] } = await tx.query(`SELECT COALESCE(SUM(pg_catalog.octet_length(ciphertext)),0) AS bytes ${requestedKeys}`, filters);
        if (Number(size.bytes) > maxBatchBytes) throw invalid();
        const { rows } = await tx.query(`SELECT lookup_digest AS digest,${envelopeColumns} ${requestedKeys}`, filters);
        const byId = new Map(requested.map(id => [id, null]));
        for (const row of rows) {
          const id = wanted.get(row.digest);
          const entry = await openValue(encryption, keyContext(row.digest), row);
          if (entry.type !== type || entry.id !== id || !Object.hasOwn(entry, 'value')) throw invalid();
          byId.set(id, type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(entry.value) : entry.value);
        }
        return Object.fromEntries(byId);
      });
    }

    async function writeCredentials(tx, encryption, count, bytes) {
      const data = await encryption.sealBytes(credentialsContext(...scope, count), bytes);
      await tx.query(`UPDATE crm.whatsapp_session_state SET key_count=$3,envelope_version=$4,key_id=$5,nonce=$6,tag=$7,ciphertext=$8
        WHERE workspace_id=$1 AND channel_id=$2`, [workspaceId, channelId, count, ...envelopeValues(data)]);
    }

    async function set(data) {
      const records = captureChanges(data);
      try {
        await withLookup(async (tx, encryption, digest, row) => {
          let count = row.keyCount;
          for (const { type, id, bytes } of records) {
            const index = digest(type, id);
            if (!bytes) {
              const removed = await tx.query(`DELETE FROM crm.whatsapp_session_keys WHERE workspace_id=$1 AND channel_id=$2
                AND generation=$3 AND lookup_digest=$4`, [...scope, index]);
              count -= removed.rowCount;
              continue;
            }
            const material = await encryption.sealBytes(keyContext(index), bytes);
            const args = [...scope, index, ...envelopeValues(material)];
            const inserted = await tx.query(`INSERT INTO crm.whatsapp_session_keys (workspace_id,channel_id,generation,lookup_digest,
              envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, args);
            if (inserted.rowCount) count++;
            else await tx.query(`UPDATE crm.whatsapp_session_keys SET envelope_version=$5,key_id=$6,nonce=$7,tag=$8,ciphertext=$9
              WHERE workspace_id=$1 AND channel_id=$2 AND generation=$3 AND lookup_digest=$4`, args);
          }
          if (count < 0 || count > maxSessionKeys) throw invalid();
          if (count !== row.keyCount) {
            const previous = await encryption.openBytes(credentialsContext(...scope, row.keyCount), row);
            try { await writeCredentials(tx, encryption, count, previous); }
            finally { previous.fill(0); }
          }
        });
      } finally { for (const { bytes } of records) bytes?.fill(0); }
    }

    return {
      state: { creds, keys: { get, set } },
      assertCurrent: expectedAccount => withCurrent(async (_tx, row) => {
        if (expectedAccount === undefined) return;
        const saved = await withBatchRecordEncryption(keyProvider, encryption =>
          openValue(encryption, credentialsContext(...scope, row.keyCount), row));
        if (!expectedAccount || pairedAccount(saved) !== expectedAccount) throw stale();
      }),
      ...(receiveInbound && {
        async captureIncoming(events, reportedAccount, isCurrent = () => true) {
          if (!Array.isArray(events)) throw invalid();
          const candidates = events.filter(event => event?.textOnly === true && event.direction === 'in');
          const account = whatsappSessionAccount(reportedAccount);
          const total = { received: 0, duplicate: 0 };
          for (let start = 0; start < candidates.length && isCurrent(); start += whatsappInboundBatchSize) {
            const batch = candidates.slice(start, start + whatsappInboundBatchSize);
            const result = await withCurrent(async (tx, row) => {
              const saved = await withBatchRecordEncryption(keyProvider, encryption =>
                openValue(encryption, credentialsContext(...scope, row.keyCount), row));
              if (!isCurrent() || !account || pairedAccount(saved) !== account) throw stale();
              const recorded = await receiveInbound(tx, { workspaceId, channelId, generation, account }, batch);
              if (!isCurrent()) throw stale();
              return recorded;
            });
            total.received += result.received;
            total.duplicate += result.duplicate;
          }
          return total;
        }
      }),
      async saveCreds() {
        const bytes = serialize(creds);
        try {
          await withCurrent((tx, row) => withBatchRecordEncryption(keyProvider, async encryption => {
            const previous = await encryption.openBytes(credentialsContext(...scope, row.keyCount), row);
            previous.fill(0);
            await writeCredentials(tx, encryption, row.keyCount, bytes);
          }));
        } finally { bytes.fill(0); }
      },
      async close() {
        await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`UPDATE crm.whatsapp_session_state SET owner_id=NULL
          WHERE workspace_id=$1 AND channel_id=$2 AND generation=$3 AND owner_id=$4`, [...scope, ownerId]));
      }
    };
  }

  async function pauseRestored(tx, workspaceId) {
    const { rows } = await tx.query(`SELECT ${sessionColumns} FROM crm.whatsapp_session_state WHERE workspace_id=$1 FOR UPDATE`, [workspaceId]);
    await withBatchRecordEncryption(keyProvider, async encryption => {
      for (const row of rows) {
        const scope = [workspaceId, row.channelId, row.generation];
        await openValue(encryption, credentialsContext(...scope, row.keyCount), row);
        await pinLookup(...scope, row, async ({ digest }) => {
          let after = '', checked = 0;
          for (;;) {
            const { rows: keys } = await tx.query(`SELECT lookup_digest AS digest,${envelopeColumns}
              FROM crm.whatsapp_session_keys WHERE workspace_id=$1 AND channel_id=$2 AND generation=$3 AND lookup_digest>$4
              ORDER BY lookup_digest LIMIT 32`, [...scope, after]);
            for (const key of keys) {
              const entry = await openValue(encryption, coordinate(...scope, keyPurpose, key.digest), key);
              assertCategory(entry.type); assertKey(entry.id);
              if (!Object.hasOwn(entry, 'value') || keyIndex(digest, ...scope, entry.type, entry.id) !== key.digest) throw invalid();
            }
            checked += keys.length;
            if (checked > row.keyCount) throw invalid();
            if (keys.length < 32) break;
            after = keys.at(-1).digest;
          }
          if (checked !== row.keyCount) throw invalid();
        });
      }
    });
    await tx.query(`UPDATE crm.whatsapp_session_state SET owner_id=NULL,restore_paused=true
      WHERE workspace_id=$1 AND restore_paused=false`, [workspaceId]);
    return rows.length;
  }

  return {
    open,
    pauseRestored,
    suspendChannel(tx, workspaceId, channelId) {
      return tx.query('UPDATE crm.whatsapp_session_state SET owner_id=NULL WHERE workspace_id=$1 AND channel_id=$2 AND owner_id IS NOT NULL',
        [workspaceId, channelId]);
    }
  };
}
