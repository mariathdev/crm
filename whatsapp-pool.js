import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve as resolvePath, join } from 'node:path';
import { createWhatsApp } from './whatsapp.js';

export class WhatsAppPoolError extends Error {
  constructor(status, message, code = 'channel_error') { super(message); this.status = status; this.code = code; }
}
const accountId = value => typeof value === 'string' && /^\d+@(s\.whatsapp\.net|lid)$/.test(value.replace(/:\d+@/, '@')) ? value.replace(/:\d+@/, '@') : null;
const channelName = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) throw new WhatsAppPoolError(400, 'Dê ao número um nome de até 80 caracteres.');
  return value.trim();
};
const time = () => new Date().toISOString();

/** One independent WhatsApp adapter per workspace channel. No session or message data is shared across channels. */
export function createWhatsAppPool({
  directory, enabled = true, createChannel = createWhatsApp,
  onSync = () => {}, onNativeLabel = () => {}, wantsMedia = () => false,
  onChange = () => {}, maxChannels = 20
} = {}) {
  if (!directory) throw new Error('Informe a pasta de dados dos canais.');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = resolvePath(directory, 'channels.sqlite');
  const db = new DatabaseSync(filename);
  try { chmodSync(filename, 0o600); } catch { /* The parent directory controls Windows ACLs. */ }
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS whatsapp_channels (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, account TEXT,
      archived INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const rowFor = id => db.prepare('SELECT * FROM whatsapp_channels WHERE id=?').get(id);
  const allRows = () => db.prepare('SELECT * FROM whatsapp_channels ORDER BY created_at,id').all();
  const sessionDirectory = id => id === 'primary' ? join(directory, 'whatsapp-session') : join(directory, 'whatsapp-channels', id, 'session');
  function savedAccount(id) {
    try { return accountId(JSON.parse(readFileSync(join(sessionDirectory(id), 'creds.json'), 'utf8')).me?.id); }
    catch { return null; }
  }
  if (!allRows().length) {
    const stamp = time();
    db.prepare('INSERT INTO whatsapp_channels VALUES(?,?,?,?,?,?,?)').run('primary', 'WhatsApp principal', savedAccount('primary'), 0, 0, stamp, stamp);
    db.prepare('INSERT OR REPLACE INTO channel_settings VALUES(?,?)').run('default', 'primary');
  }
  const adapters = new Map();
  const wrappers = new Map();
  const channelErrors = new Map();
  let closed = false;

  function need(id, allowArchived = false) {
    if (closed) throw new WhatsAppPoolError(503, 'O gerenciador de canais está encerrado.');
    const row = rowFor(id);
    if (!row || row.archived && !allowArchived) throw new WhatsAppPoolError(404, 'Número de WhatsApp não encontrado.', 'channel_not_found');
    return row;
  }
  function changed(id) { try { onChange({ channelId: id }); } catch { /* Observers cannot interrupt channel persistence. */ } }
  function defaultId() {
    const selected = db.prepare("SELECT value FROM channel_settings WHERE key='default'").get()?.value;
    if (selected && rowFor(selected) && !rowFor(selected).archived) return selected;
    const first = allRows().find(row => !row.archived)?.id || null;
    if (first) db.prepare('INSERT OR REPLACE INTO channel_settings VALUES(?,?)').run('default', first);
    return first;
  }
  function rejectDuplicate(id, owner) {
    const previous = channelErrors.get(id);
    channelErrors.set(id, { code: 'DUPLICATE_ACCOUNT', duplicateOf: owner.id, detail: `Este número já está cadastrado no canal “${owner.name}”. Use o canal existente.` });
    if (!previous) {
      void Promise.resolve(adapters.get(id)?.disconnect?.()).catch(() => {});
      changed(id);
    }
    return false;
  }
  function acceptAccount(id, value) {
    const row = rowFor(id), account = accountId(value);
    if (!row || row.archived || !account) return false;
    const owner = allRows().find(other => other.id !== id && !other.archived && other.account === account);
    if (owner) return rejectDuplicate(id, owner);
    if (row.account !== account) {
      db.prepare('UPDATE whatsapp_channels SET account=?,updated_at=? WHERE id=?').run(account, time(), id);
      changed(id);
    }
    return true;
  }
  function rawAdapter(id) {
    const row = need(id);
    if (adapters.has(id)) return adapters.get(id);
    const adapter = createChannel({
      authDir: sessionDirectory(id),
      sync(events, account) {
        if (!enabled || closed || rowFor(id)?.archived) return;
        const identity = accountId(account) || accountId(adapters.get(id)?.account?.()) || rowFor(id)?.account;
        if (!identity || !acceptAccount(id, identity)) return;
        onSync(events.map(event => ({ ...event, channelId: id, account: identity })), identity, id);
        changed(id);
      },
      onNativeLabel(account, change) {
        if (!enabled || closed || rowFor(id)?.archived || !acceptAccount(id, account)) return;
        onNativeLabel(accountId(account), change, id);
        changed(id);
      },
      wantsMedia: account => Boolean(enabled && !closed && !rowFor(id)?.archived && wantsMedia(id, accountId(account) || rowFor(id)?.account)),
      onState(status, account) {
        if (closed || rowFor(id)?.archived) return;
        if (status.state === 'online' && account) acceptAccount(id, account);
        changed(id);
      }
    });
    if (!adapter || typeof adapter.status !== 'function' || typeof adapter.connect !== 'function' || typeof adapter.send !== 'function') throw new Error('Adaptador de WhatsApp inválido.');
    adapters.set(id, adapter);
    return adapter;
  }
  function channelStatus(id, { includeQr = true, allowArchived = false } = {}) {
    const row = need(id, allowArchived);
    const adapter = !row.archived ? adapters.get(id) : null;
    let state = !enabled ? { state: 'demo', detail: 'O canal está desativado nesta instalação.' } : adapter?.status() || { state: 'offline', history: { state: 'waiting' }, savedSession: existsSync(join(sessionDirectory(id), 'creds.json')) };
    const currentAccount = accountId(adapter?.account?.());
    if (currentAccount && state.state === 'online') acceptAccount(id, currentAccount);
    const error = channelErrors.get(id);
    if (error) state = { ...state, state: 'offline', ...error, qr: undefined };
    if (row.archived) state = { state: 'archived', history: state.history, savedSession: existsSync(join(sessionDirectory(id), 'creds.json')) };
    const fresh = rowFor(id);
    const result = {
      id, name: fresh.name, number: (fresh.account || '').split('@')[0] || null,
      account: fresh.account || null,
      currentAccount: state.state === 'online' && !error ? currentAccount || fresh.account || null : null,
      ...state, isDefault: defaultId() === id, archived: Boolean(fresh.archived), paused: Boolean(fresh.paused),
      createdAt: fresh.created_at, updatedAt: fresh.updated_at
    };
    if (!includeQr) delete result.qr;
    return result;
  }
  function listChannels({ includeArchived = false, includeQr = false } = {}) {
    return allRows().filter(row => includeArchived || !row.archived).map(row => channelStatus(row.id, { includeQr, allowArchived: includeArchived }));
  }
  function requireOnline(id, expectedAccount) {
    const metadata = channelStatus(id, { includeQr: false });
    if (!enabled) throw new WhatsAppPoolError(409, 'O WhatsApp está desativado nesta instalação.', 'channel_disabled');
    if (metadata.state !== 'online' || !metadata.currentAccount) throw new WhatsAppPoolError(409, `O número “${metadata.name}” não está conectado. Escolha um número conectado ou reconecte este canal.`, 'channel_offline');
    if (expectedAccount && metadata.currentAccount !== accountId(expectedAccount)) throw new WhatsAppPoolError(409, 'O número conectado mudou. Revise o canal de saída antes de enviar.', 'channel_account_changed');
    return metadata;
  }
  function channel(id) {
    need(id);
    if (wrappers.has(id)) return wrappers.get(id);
    const wrapper = {
      id, channelId: id,
      status: options => channelStatus(id, options),
      account: () => channelStatus(id, { includeQr: false }).currentAccount || undefined,
      connect: options => connect(id, options),
      disconnect: () => disconnect(id),
      async send(address, body, attachment, menu) {
        const metadata = requireOnline(id);
        const adapter = rawAdapter(id);
        if (accountId(adapter.account?.()) !== metadata.currentAccount) throw new WhatsAppPoolError(409, 'O número do canal mudou durante o envio.', 'channel_account_changed');
        return adapter.send(address, body, attachment, menu);
      },
      async changeNativeLabel(address, labelId, active) {
        requireOnline(id);
        const adapter = rawAdapter(id);
        if (typeof adapter.changeNativeLabel !== 'function') throw new WhatsAppPoolError(409, 'Este canal não oferece edição de etiquetas.');
        return adapter.changeNativeLabel(address, labelId, active);
      }
    };
    wrappers.set(id, wrapper);
    return wrapper;
  }
  function findByAccount(value, { requireOnline: online = true } = {}) {
    const account = accountId(value);
    if (!account) return null;
    const matches = listChannels().filter(item => !item.duplicateOf && (online ? item.currentAccount === account && item.state === 'online' : item.account === account));
    if (matches.length > 1) throw new WhatsAppPoolError(409, 'O mesmo número está vinculado a mais de um canal. Revise as conexões.', 'channel_ambiguous');
    return matches[0] ? channel(matches[0].id) : null;
  }
  function resolve({ channelId, account, requireOnline: online = true } = {}) {
    let selected;
    if (channelId !== undefined && channelId !== null && channelId !== '') selected = channel(channelId);
    else if (account) selected = findByAccount(account, { requireOnline: online });
    else {
      const id = defaultId();
      if (id) selected = channel(id);
    }
    if (!selected) throw new WhatsAppPoolError(409, 'Escolha um número de WhatsApp conectado.', 'channel_unavailable');
    if (online) requireOnline(selected.id, account);
    else if (account && channelStatus(selected.id, { includeQr: false }).account !== accountId(account)) throw new WhatsAppPoolError(409, 'O canal não corresponde ao número desta conversa.', 'channel_account_changed');
    return selected;
  }
  function create({ name } = {}) {
    if (listChannels().length >= maxChannels) throw new WhatsAppPoolError(400, `Esta conta permite até ${maxChannels} números de WhatsApp.`);
    const stamp = time(), id = randomUUID();
    db.prepare('INSERT INTO whatsapp_channels VALUES(?,?,?,?,?,?,?)').run(id, channelName(name), null, 0, 0, stamp, stamp);
    if (!defaultId()) setDefaultId(id);
    changed(id);
    return channelStatus(id, { includeQr: false });
  }
  function update(id, { name, isDefault } = {}) {
    need(id);
    if (name !== undefined) db.prepare('UPDATE whatsapp_channels SET name=?,updated_at=? WHERE id=?').run(channelName(name), time(), id);
    if (isDefault === true) setDefaultId(id);
    changed(id);
    return channelStatus(id, { includeQr: false });
  }
  function setDefaultId(id) {
    need(id);
    db.prepare('INSERT OR REPLACE INTO channel_settings VALUES(?,?)').run('default', id);
    changed(id);
    return channelStatus(id, { includeQr: false });
  }
  async function connect(id, { fresh = false } = {}) {
    need(id);
    if (!enabled) throw new WhatsAppPoolError(409, 'O WhatsApp está desativado nesta instalação.', 'channel_disabled');
    if (typeof fresh !== 'boolean') throw new WhatsAppPoolError(400, 'Parâmetro de pareamento inválido.');
    channelErrors.delete(id);
    db.prepare('UPDATE whatsapp_channels SET paused=0,updated_at=? WHERE id=?').run(time(), id);
    try { await rawAdapter(id).connect({ fresh }); }
    finally { changed(id); }
    const result = channelStatus(id);
    if (result.duplicateOf) throw new WhatsAppPoolError(409, result.detail, 'DUPLICATE_ACCOUNT');
    return result;
  }
  async function disconnect(id) {
    need(id);
    db.prepare('UPDATE whatsapp_channels SET paused=1,updated_at=? WHERE id=?').run(time(), id);
    await adapters.get(id)?.disconnect?.();
    changed(id);
    return channelStatus(id, { includeQr: false });
  }
  async function remove(id) {
    need(id);
    await disconnect(id);
    db.prepare('UPDATE whatsapp_channels SET archived=1,updated_at=? WHERE id=?').run(time(), id);
    wrappers.delete(id);
    defaultId();
    changed(id);
    return { archived: true, id };
  }
  async function restore() {
    if (!enabled || closed) return [];
    return Promise.allSettled(allRows().filter(row => !row.archived && !row.paused && existsSync(join(sessionDirectory(row.id), 'creds.json'))).map(row => connect(row.id)));
  }
  async function close() {
    if (closed) return;
    closed = true;
    await Promise.allSettled([...adapters.values()].map(adapter => adapter.disconnect?.()));
    db.close();
  }
  return { listChannels, channels: listChannels, get: id => channelStatus(id, { includeQr: false }), status: channelStatus, channel, resolve, findByAccount, create, update, connect, disconnect, remove, defaultId, setDefaultId, restore, close };
}
