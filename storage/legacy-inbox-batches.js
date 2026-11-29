import { createHash } from 'node:crypto';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { legacyId } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const maximumBatchSize = 100;
const formatVersion = 1;

export function legacyInboxPlanSha256(manifestSha256, batchSize) {
  return createHash('sha256')
    .update(JSON.stringify(['follow-leadz.crm.inbox-batches', formatVersion, manifestSha256, batchSize])).digest('hex');
}

function invalidInbox(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_INBOX_INVALID' });
}

function readInboxBatches(database, batchSize) {
  const invalidMessage = database.prepare(`SELECT 1 FROM main.messages
    WHERE typeof(id) <> 'integer' OR id < 1 LIMIT 1`).get();
  const duplicateMessage = database.prepare('SELECT 1 FROM main.messages GROUP BY id HAVING count(*) > 1 LIMIT 1').get();
  if (invalidMessage || duplicateMessage) throw invalidInbox('A caixa possui um ID de mensagem inválido ou repetido.');
  const orphan = database.prepare(`SELECT 1 FROM main.messages AS message
    WHERE typeof(message.lead_id) <> 'integer' OR NOT EXISTS (
    SELECT 1 FROM main.leads AS lead WHERE lead.id = message.lead_id
  ) LIMIT 1`).get();
  if (orphan) throw invalidInbox('A caixa de entrada possui mensagem sem lead na mesma empresa.');

  const query = database.prepare(`SELECT lead.id, count(message.lead_id) AS messages
    FROM main.leads AS lead LEFT JOIN main.messages AS message ON message.lead_id = lead.id
    GROUP BY lead.id ORDER BY lead.id`);
  query.setReadBigInts(true);
  const batches = [];
  let leadIds = [];
  let messages = 0n;
  let totalLeads = 0n;
  let totalMessages = 0n;

  function finishBatch() {
    batches.push({ batchNumber: batches.length + 1, leadIds, messageCount: messages.toString() });
    leadIds = [];
    messages = 0n;
  }

  for (const row of query.iterate()) {
    if (typeof row.id !== 'bigint' || row.id < 1n) throw invalidInbox('A caixa possui um ID de lead inválido.');
    leadIds.push(legacyId(row.id));
    messages += row.messages;
    totalLeads += 1n;
    totalMessages += row.messages;
    if (leadIds.length === batchSize) finishBatch();
  }
  if (leadIds.length > 0) finishBatch();
  return { leadCount: totalLeads.toString(), messageCount: totalMessages.toString(), batches };
}

export async function inspectLegacyInboxPlan(directory, expectedInventory, batchSize, inspectWorkspace) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > maximumBatchSize) {
    throw new TypeError('Informe um tamanho de lote entre 1 e 100.');
  }
  const manifest = structuredClone(expectedInventory);
  const projections = new Map();
  const { manifestSha256 } = await reconcileLegacyIdentity(directory, manifest, {
    inspectInbox(database, workspaceId) {
      const projection = readInboxBatches(database, batchSize);
      projections.set(workspaceId, projection);
      inspectWorkspace?.(database, workspaceId, projection.batches);
    }
  });
  const workspaces = manifest.workspaces.map(({ id, provisioned, databases }) => {
    if (!provisioned) return { workspaceId: id, status: 'unprovisioned', leadCount: '0', messageCount: '0', batches: [] };
    const projection = projections.get(id);
    const source = databases.find(database => database.file.endsWith('inbox.sqlite'));
    const counts = new Map(source.tables.map(({ name, rows }) => [name, rows]));
    if (projection.leadCount !== counts.get('leads') || projection.messageCount !== counts.get('messages')) {
      throw invalidInbox('As contagens dos lotes divergem do inventário da caixa de entrada.');
    }
    return { workspaceId: id, status: 'ready', ...projection };
  });
  const planSha256 = legacyInboxPlanSha256(manifestSha256, batchSize);
  return { formatVersion, manifestSha256, planSha256, batchSize, workspaces };
}

/** Planeja lotes por empresa usando a cópia congelada e seu manifesto aceito. */
export function planLegacyInboxBatches(directory, expectedInventory, { batchSize = maximumBatchSize } = {}) {
  return inspectLegacyInboxPlan(directory, expectedInventory, batchSize);
}

/** Executa uma leitura síncrona na empresa selecionada. O resultado só sai após a conferência da cópia. */
export async function inspectLegacyInboxBatch(directory, expectedInventory, {
  workspaceId, batchNumber, planSha256, batchSize = maximumBatchSize
} = {}, inspect) {
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isSafeInteger(batchNumber) || batchNumber < 1
    || typeof planSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(planSha256) || typeof inspect !== 'function') {
    throw new TypeError('Informe a empresa e a posição no plano aceito da caixa de entrada.');
  }
  let selection;
  const plan = await inspectLegacyInboxPlan(directory, expectedInventory, batchSize, (database, currentWorkspace, batches) => {
    if (workspaceId !== currentWorkspace || batchNumber > batches.length) return;
    const batch = batches[batchNumber - 1];
    selection = { result: inspect(database, { ...batch, leadIds: [...batch.leadIds] }) };
  });
  if (plan.planSha256 !== planSha256 || !selection) {
    throw invalidInbox('O lote diverge do plano aceito da caixa de entrada.');
  }
  return selection.result;
}

export function readSelectedLegacyContacts(database, leadIds) {
  const columns = database.prepare('PRAGMA main.table_info(leads)').all();
  const email = columns.some(column => column.name === 'email') ? 'email' : 'NULL AS email';
  const select = database.prepare(`SELECT id, channel, name, address, ${email} FROM main.leads
    WHERE id IN (${leadIds.map(() => '?').join(', ')}) ORDER BY id`);
  select.setReadBigInts(true);
  const contacts = select.all(...leadIds.map(id => BigInt(id))).map(row => ({ ...row, id: legacyId(row.id) }));
  if (contacts.length !== leadIds.length || contacts.some((contact, index) => contact.id !== leadIds[index])) {
    throw invalidInbox('Os contatos encontrados divergem da posição prevista no lote.');
  }
  return contacts;
}

/** Lê apenas a projeção de contatos de um lote aceito, dentro da mesma conferência da cópia. */
export function readLegacyInboxContactBatch(directory, expectedInventory, selection) {
  return inspectLegacyInboxBatch(directory, expectedInventory, selection,
    (database, { leadIds }) => readSelectedLegacyContacts(database, leadIds));
}
