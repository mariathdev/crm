import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCrm } from '../crm.js';
import { withWorkspaceTransaction } from './postgres.js';

const receiptPrefix = 'demo-';
export const demoProviderReference = id => receiptPrefix + id;
const pending = () => Object.assign(new Error('Existem envios sem conciliação no escritor PostgreSQL.'), { code: 'DEMO_ROLLBACK_PENDING' });
const mismatch = () => Object.assign(new Error('O histórico local diverge dos envios confirmados.'), { code: 'DEMO_ROLLBACK_MISMATCH' });

function matches(row, message) {
  const { account, channelId, senderUserId, senderKind } = message.metadata;
  return String(row.id) === message.id && row.body === message.body && row.created_at === message.createdAt && row.account === account
    && row.channel_id === channelId && row.sender_user_id === senderUserId && row.sender_kind === senderKind;
}

async function planWorkspace({ pool, messages, intents }, { id: workspaceId, directory }) {
  const { rows } = await withWorkspaceTransaction(pool, workspaceId, tx =>
    tx.query(`SELECT job.id,job.state FROM crm.send_intents job WHERE job.workspace_id=$1
      AND (job.state<>'blocked' OR EXISTS (SELECT 1 FROM crm.send_attempts attempt
        WHERE attempt.workspace_id=job.workspace_id AND attempt.intent_id=job.id))`, [workspaceId]));
  if (rows.some(row => row.state !== 'confirmed')) throw pending();
  const receipts = new Map();
  for (const { id } of rows) {
    const result = await intents.result(workspaceId, id, { includeMessage: true });
    if (result?.state !== 'confirmed' || !result.externalId.startsWith(receiptPrefix) || receipts.has(result.externalId)) throw mismatch();
    receipts.set(result.externalId, result);
  }
  const filename = join(directory, 'inbox.sqlite');
  if (!existsSync(filename)) {
    if (receipts.size) throw mismatch();
    return { filename, changes: [] };
  }
  const source = new DatabaseSync(filename, { readOnly: true });
  try {
    const local = source.prepare(`SELECT id, body, created_at, account, channel_id, sender_user_id, sender_kind FROM messages
      WHERE lead_id=? AND direction='out' AND (raw_external_id=? OR external_id=?)`);
    const occupied = source.prepare('SELECT 1 FROM messages WHERE id=?');
    const changes = [];
    for (const { id } of source.prepare("SELECT id FROM leads WHERE channel='demo' ORDER BY id").iterate()) {
      let page, before;
      do {
        page = await messages.page(workspaceId, id, before);
        for (const message of page.messages) {
          if (!message.externalId.startsWith(receiptPrefix)) continue;
          const receipt = receipts.get(message.externalId);
          if (!receipt || message.direction !== 'out' || receipt.channelId !== 'demo' || receipt.accountId !== 'demo'
            || message.contactId !== receipt.leadId || message.metadata?.channelId !== receipt.channelId
            || message.metadata.account !== receipt.accountId || message.metadata.senderKind !== 'human'
            || message.metadata.senderUserId !== receipt.actorId || message.body !== receipt.body) throw mismatch();
          receipts.delete(message.externalId);
          const existing = local.all(id, message.externalId, 'channel:demo:' + message.externalId);
          if (existing.length > 1 || (existing[0] && !matches(existing[0], message))) throw mismatch();
          if (!existing.length) {
            const messageId = Number(message.id);
            if (!Number.isSafeInteger(messageId) || messageId < 1 || occupied.get(messageId)) throw mismatch();
            changes.push({ id, message });
          }
        }
        before = page.messages[0]?.id;
      } while (page.hasMore);
    }
    if (receipts.size) throw mismatch();
    return { filename, changes };
  } finally { source.close(); }
}

/** Release the marker separately, after verifying the report. The caller holds the writer lock throughout. */
export async function restoreDemoHistory(ports, workspaces) {
  const plans = [];
  for (const scope of workspaces) plans.push(await planWorkspace(ports, scope));
  let restored = 0;
  for (const { filename, changes } of plans) {
    if (!changes.length) continue;
    const crm = openCrm(filename, { externalAutomations: true });
    try {
      for (const { id, message } of changes) {
        const { account, channelId, senderUserId, senderKind } = message.metadata;
        crm.restoreConfirmedOutbound(Number(message.id), id, message.externalId, message.body, account,
          { channelId, userId: senderUserId, senderKind, createdAt: message.createdAt });
        restored += 1;
      }
    } finally { crm.close(); }
  }
  for (const scope of workspaces) if ((await planWorkspace(ports, scope)).changes.length) throw mismatch();
  return { workspaces: workspaces.length, restored };
}
