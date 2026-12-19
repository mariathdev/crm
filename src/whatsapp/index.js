import {adReferral} from '../leads/tools.js';
import { isCanonicalWhatsAppPhoneAddress } from '../leads/contacts.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Browsers, normalizeMessageContent, generateMessageIDV2, generateWAMessageFromContent, proto } from 'baileys';

const historyTypes = proto.HistorySync.HistorySyncType;

let webVersion;
// The protocol version WhatsApp Web accepts moves; the package default goes stale (405 before the QR).
// WHATSAPP_WEB_VERSION=x.y.z pins one; otherwise the current published one is fetched once, with the package default as fallback.
async function resolveWebVersion(fetchLatestWaWebVersion) {
  const pinned = process.env.WHATSAPP_WEB_VERSION;
  if (/^\d+\.\d+\.\d+$/.test(pinned || '')) return pinned.split('.').map(Number);
  if (webVersion) return webVersion;
  try {
    const latest = await Promise.race([fetchLatestWaWebVersion({}), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000).unref())]);
    if (Array.isArray(latest?.version) && latest.version.length === 3 && latest.version.every(Number.isInteger)) webVersion = latest.version;
  } catch { /* keep the package default */ }
  return webVersion;
}

async function loadBaileys() {
  const [baileys, { default: qrCode }] = await Promise.all([import('baileys'), import('qrcode')]);
  const version = await resolveWebVersion(baileys.fetchLatestWaWebVersion);
  return { ...baileys, version, makeSocket: baileys.default, renderQr: value => qrCode.toDataURL(value, { width: 320, margin: 4 }) };
}

export function createWhatsApp({ authDir, sessionStore, sync, onNativeLabel, wantsMedia, onState, load = loadBaileys, retryDelay = 1500 }) {
  if (sessionStore && (authDir || typeof sessionStore.open !== 'function')) {
    throw new TypeError('Informe apenas um armazenamento para a sessão do WhatsApp.');
  }
  let socket;
  let activeSession;
  let savedSession = false;
  let stopping;
  let starting;
  let retryTimer;
  let retries = 0;
  let status = { state: 'offline' };
  let history = { state: 'waiting' };
  let lifecycle = 0;
  let drainCredentials = async () => {};

  function setStatus(value) {
    status = value;
    try { onState?.({ ...status, history }, directAddress(socket?.user?.id)); } catch { /* UI observers never break the channel. */ }
  }
  function assertLifecycle(version) {
    if (version !== lifecycle) throw Object.assign(new Error('A conexão foi interrompida.'), { code: 'CONNECTION_CANCELLED' });
  }

  const hasSavedSession = () => sessionStore ? savedSession : existsSync(join(authDir, 'creds.json'));
  const sessionUnavailable = 'A sessão do WhatsApp perdeu o armazenamento autorizado.';

  function failSession(connection) {
    if (connection && socket === connection) void disconnect(sessionUnavailable);
  }

  async function assertCurrentSocket(connection, expectedAccount) {
    const session = activeSession;
    if (!session || socket !== connection) throw new Error(sessionUnavailable);
    try { await session.assertCurrent(expectedAccount); }
    catch (error) {
      failSession(connection);
      throw error;
    }
    if (socket !== connection || activeSession !== session) throw new Error(sessionUnavailable);
  }

  function assertOnline(connection) {
    if (socket !== connection || status.state !== 'online') throw new Error('Canal indisponível');
  }

  function connect({ fresh = false } = {}) {
    if (stopping) return Promise.reject(Object.assign(new Error('A conexão está sendo encerrada.'), { code: 'SESSION_BUSY' }));
    if (fresh && (starting || socket || retryTimer)) {
      return Promise.reject(Object.assign(new Error('Há uma conexão em andamento.'), { code: 'SESSION_BUSY' }));
    }
    if (starting) return starting;
    if (socket || retryTimer) return Promise.resolve();
    const version = ++lifecycle;
    starting = Promise.resolve().then(() => start(fresh, version)).catch(error => {
      if (version !== lifecycle) throw error;
      setStatus({
        state: 'offline',
        detail: error.code === 'SESSION_ARCHIVE_FAILED'
          ? 'Não foi possível arquivar a sessão anterior. Confira as permissões da pasta de dados.'
          : 'Falha ao iniciar o canal. Confira as dependências e a rede.'
      });
      throw error;
    }).finally(() => { starting = undefined; });
    setStatus({ state: 'connecting' });
    return starting;
  }

  async function start(fresh, version) {
    assertLifecycle(version);
    if (fresh) {
      if (!sessionStore) {
        try {
          await rename(authDir, authDir + '-anterior-' + randomUUID());
        } catch (error) {
          if (error.code !== 'ENOENT') {
            throw Object.assign(new Error('Falha ao arquivar a sessão.'), { code: 'SESSION_ARCHIVE_FAILED' });
          }
        }
      }
      retries = 0;
      history = { state: 'waiting' };
    }
    const loaded = await load();
    assertLifecycle(version);
    let managedSession, credentials;
    try {
      if (sessionStore) {
        managedSession = await sessionStore.open({ fresh });
        credentials = managedSession;
        savedSession = Boolean(credentials.state.creds.registered || credentials.state.creds.me?.id);
      } else {
        await mkdir(authDir, { recursive: true, mode: 0o700 });
        assertLifecycle(version);
        credentials = await loaded.useMultiFileAuthState(authDir);
      }
      assertLifecycle(version);
      const marker = sessionStore ? null : join(authDir, 'native-labels-v1');
      const { state } = credentials;
      const rebuild = Boolean(marker && onNativeLabel && state.creds.myAppStateKeyId && state.keys && !existsSync(marker));
      if (rebuild) {
        // Previous Inbox versions consumed app-state updates without keeping labels.
        await state.keys.set({ 'app-state-sync-version': { regular: null } });
        assertLifecycle(version);
      }
      attachSocket(loaded, credentials, managedSession, version, marker, rebuild);
    } catch (error) {
      const failed = socket;
      socket = undefined;
      activeSession = undefined;
      try { await failed?.end?.(new Error('Falha ao configurar o canal.')); }
      catch { /* The partially configured transport can already be closed. */ }
      await managedSession?.close().catch(() => {});
      throw error;
    }
  }

  function attachSocket({ makeSocket, DisconnectReason, DEFAULT_CONNECTION_CONFIG, renderQr, version: webVersion_ }, { state, saveCreds },
    managedSession, version, labelMarker, rebuildLabels) {
    // The library receives the same store contract, including fail-closed key operations.
    let connection;
    const keyOperation = operation => async (...args) => {
      try { return await operation(...args); }
      catch (error) {
        failSession(connection);
        throw error;
      }
    };
    const auth = managedSession ? { creds: state.creds,
      keys: { get: keyOperation(state.keys.get), set: keyOperation(state.keys.set) } } : state;
    connection = makeSocket({
      auth,
      ...(webVersion_ && { version: webVersion_ }),
      connectTimeoutMs: 12000,
      // The Web profile avoids the 428 seen with Desktop during QR registration.
      browser: Browsers.macOS('Chrome'),
      syncFullHistory: true,
      shouldSyncHistoryMessage: ({ syncType }) => syncType !== historyTypes.INITIAL_STATUS_V3,
      markOnlineOnConnect: false,
      logger: DEFAULT_CONNECTION_CONFIG.logger.child({}, { level: 'silent' })
    });
    socket = connection;
    activeSession = managedSession;
    let qrVersion = 0;
    let closing = false;
    let credentialWrites = Promise.resolve();
    drainCredentials = () => credentialWrites;

    connection.ev.on('creds.update', () => {
      if (socket !== connection || closing) return;
      credentialWrites = credentialWrites.then(async () => {
        await saveCreds();
        if (managedSession) savedSession = Boolean(state.creds.registered || state.creds.me?.id);
      }).catch(() => {
        console.error('Falha ao persistir credenciais do WhatsApp.');
        if (managedSession) failSession(connection);
      });
    });

    connection.ev.on('connection.update', async ({ connection: phase, lastDisconnect, qr }) => {
      if (socket !== connection || closing) return;
      if (phase === 'open') {
        qrVersion++;
        retries = 0;
        setStatus({ state: 'online' });
        if (rebuildLabels) {
          void (async () => {
            await connection.resyncAppState(['regular'], false);
            const cursor = await state.keys.get('app-state-sync-version', ['regular']);
            if (socket === connection && !closing && cursor.regular?.version > 0) {
              await writeFile(labelMarker, '', { mode: 0o600 });
            }
          })().catch(() => console.warn('Não foi possível recuperar a sincronização inicial das etiquetas.'));
        }
        return;
      }
      if (phase === 'close') {
        closing = true;
        const qrVersionBeforeClose = qrVersion;
        qrVersion++;
        setStatus({ state: 'connecting' });
        await credentialWrites;
        if (socket !== connection || version !== lifecycle) return;
        if (managedSession) {
          try { await managedSession.close(); }
          catch { failSession(connection); return; }
          if (socket !== connection || version !== lifecycle) return;
          activeSession = undefined;
        }
        socket = undefined;
        const error = lastDisconnect?.error;
        const value = Number(error?.output?.statusCode);
        const code = Number.isInteger(value) && value >= 100 && value <= 999 ? value : undefined;
        const temporary = [DisconnectReason.connectionClosed, DisconnectReason.connectionLost, DisconnectReason.unavailableService].includes(code);
        if ((code === DisconnectReason.restartRequired || ((state.creds.me?.id || state.creds.registered) && temporary)) && retries < 3) {
          retries++;
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            if (version === lifecycle) void connect().catch(() => {});
          }, retryDelay * retries);
          retryTimer.unref();
          setStatus({ state: 'reconnecting' });
          return;
        }
        retries = 0;
        const reason = String(error?.message ?? '');
        const network = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|timed out/i.test(reason);
        let detail = 'A conexão foi encerrada. Clique em Gerar QR para tentar novamente.';
        if (code === DisconnectReason.loggedOut) {
          detail = 'O aparelho foi desvinculado. Use Novo pareamento para gerar outro QR.';
        } else if ([DisconnectReason.badSession, DisconnectReason.multideviceMismatch].includes(code) && hasSavedSession()) {
          detail = 'A sessão salva foi rejeitada. Use Novo pareamento para gerar outro QR.';
        } else if (code === DisconnectReason.connectionReplaced) {
          detail = 'A sessão foi aberta em outro processo. Mantenha uma única instância do Inbox.';
        } else if (code === 405 && !hasSavedSession()) {
          detail = 'O WhatsApp recusou a versão do protocolo antes do QR. Atualize o conector ou fixe WHATSAPP_WEB_VERSION.';
        } else if (code === DisconnectReason.forbidden) {
          detail = 'O WhatsApp recusou a conexão. Confira o status do número antes de tentar novamente.';
        } else if (network) {
          detail = 'O servidor não conseguiu alcançar o WhatsApp Web. Confira a internet, o DNS e o acesso a web.whatsapp.com.';
        } else if (reason.includes('QR refs attempts ended')) {
          detail = 'O QR expirou. Clique para gerar outro código.';
        } else if (hasSavedSession()) {
          detail = 'A conexão encerrou usando a sessão salva. Se você removeu o vínculo no celular, use Novo pareamento.';
        } else if (code === DisconnectReason.connectionClosed && !qrVersionBeforeClose) {
          detail = 'O WhatsApp Web encerrou a conexão antes de enviar o QR.';
        }
        if (code) console.info(`WhatsApp Web: conexão encerrada (código ${code}).`);
        setStatus({ state: 'offline', detail, code });
        return;
      }
      if (qr) {
        const version = ++qrVersion;
        setStatus({ state: 'connecting' });
        try {
          const image = await renderQr(qr);
          if (version === qrVersion && socket === connection) setStatus({ state: 'pairing', qr: image });
        } catch {
          if (version === qrVersion && socket === connection) {
            setStatus({ state: 'connecting', detail: 'Falha ao renderizar o QR. Aguardando novo código.' });
          }
        }
      }
    });

    function syncFailed(error) {
      console.error('Falha ao salvar dados do WhatsApp.', error.code ?? '');
      if (socket === connection && !closing) history = { state: 'error' };
      return false;
    }

    function persist(events) {
      if (!events.length) return managedSession ? Promise.resolve(true) : true;
      const account = directAddress(connection.user?.id ?? state.creds.me?.id);
      if (managedSession) return (async () => {
        await assertCurrentSocket(connection);
        if (socket !== connection || closing) return false;
        if (managedSession.captureIncoming) {
          await credentialWrites;
          if (socket !== connection || closing) return false;
          try { await managedSession.captureIncoming(events, account, () => socket === connection && !closing); }
          catch (error) {
            if (error.code === 'WHATSAPP_SESSION_STALE') failSession(connection);
            throw error;
          }
        } else await sync(events, account);
        return socket === connection && !closing;
      })().catch(syncFailed);
      try {
        sync(events, account);
        return true;
      } catch (error) { return syncFailed(error); }
    }

    const identities = new Map();
    function remember(address, alternate, name) {
      if (!address) return;
      const previous = identities.get(address);
      identities.set(address, { alternate: alternate || previous?.alternate, name: name || previous?.name });
      if (alternate) {
        identities.set(alternate, { alternate: address, name: name || identities.get(alternate)?.name });
      }
    }

    function contactEvents(contacts) {
      return contacts.flatMap(contact => {
        const address = directAddress(contact.id);
        if (!address) return [];
        const candidate = directAddress(address.endsWith('@lid') ? contact.phoneNumber : contact.lid);
        const alternate = oppositeAddress(address, candidate);
        const name = contact.name || contact.verifiedName || contact.notify;
        remember(address, alternate, name);
        return [{ channel: 'whatsapp', address, alternate, name, existingOnly: true }];
      });
    }

    function normalize(message, live) {
      const { id, fromMe, remoteJid, remoteJidAlt } = message?.key ?? {};
      const address = directAddress(remoteJid);
      if (!address || !id) return;
      const identity = identities.get(address);
      const alternate = oppositeAddress(address, directAddress(remoteJidAlt)) || identity?.alternate;
      const name = identity?.name || (!fromMe && message.pushName) || undefined;
      remember(address, alternate, name);
      const content = normalizeMessageContent(message.message);
      const body = readableBody(content);
      if (!body) return;
      const seconds = Number(message.messageTimestamp);
      const timestamp = new Date(seconds * 1000);
      return {
        channel: 'whatsapp', address, alternate, name, externalId: id, body, traffic:fromMe?undefined:adReferral(content),
        createdAt: seconds > 0 && Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : undefined,
        direction: fromMe ? 'out' : 'in', live,
        ...(managedSession && { textOnly: typeof content?.conversation === 'string' || typeof content?.extendedTextMessage?.text === 'string' }),
        listRowId: content?.listResponseMessage?.singleSelectReply?.selectedRowId
      };
    }

    connection.ev.on('lid-mapping.update', ({ lid, pn }) => {
      if (socket !== connection || closing) return;
      const address = directAddress(lid);
      const alternate = oppositeAddress(address, directAddress(pn));
      if (!alternate) return;
      remember(address, alternate);
      persist([{ channel: 'whatsapp', address, alternate, existingOnly: true }]);
    });
    for (const event of ['contacts.upsert', 'contacts.update']) {
      connection.ev.on(event, contacts => {
        if (socket === connection && !closing) persist(contactEvents(contacts));
      });
    }
    connection.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [], lidPnMappings = [], progress }) => {
      if (socket !== connection || closing) return;
      for (const { lid, pn } of lidPnMappings) {
        const address = directAddress(lid);
        remember(address, oppositeAddress(address, directAddress(pn)));
      }
      const names = contactEvents(contacts);
      const conversations = chats.flatMap(chat => {
        const address = directAddress(chat.id);
        if (!address) return [];
        return [{ channel: 'whatsapp', address, ...identities.get(address) }];
      });
      const entries = messages.map(message => normalize(message, false)).filter(Boolean);
      const saved = persist([...conversations, ...entries, ...names]);
      const updateHistory = result => {
        if (result && (conversations.length || entries.length) && socket === connection && !closing) {
          history = progress === 100 ? { state: 'received' } : { state: 'receiving', progress };
        }
      };
      if (managedSession) void saved.then(updateHistory);
      else updateHistory(saved);
    });
    connection.ev.on('messaging-history.status', ({ status: phase, syncType }) => {
      if (socket !== connection || closing || history.state === 'error') return;
      if (phase === 'complete' && syncType === historyTypes.FULL) history = { state: 'received' };
    });
    function publishLabel(change) {
      const account = directAddress(connection.user?.id ?? state.creds.me?.id);
      if (!account || socket !== connection || closing || !onNativeLabel) return;
      if (managedSession) {
        void (async () => {
          await assertCurrentSocket(connection);
          if (socket === connection && !closing) await onNativeLabel(account, change);
        })().catch(() => console.warn('Não foi possível registrar a etiqueta nativa.'));
        return;
      }
      try { onNativeLabel(account, change); }
      catch { console.warn('Não foi possível registrar a etiqueta nativa.'); }
    }
    connection.ev.on('labels.edit', label => {
      if (typeof label.id === 'string' && (label.deleted || typeof label.name === 'string')) {
        publishLabel({ ...label, kind: 'edit' });
      }
    });
    connection.ev.on('labels.association', ({ type, association }) => {
      const address = directAddress(association?.chatId);
      if (!address || association.type !== 'label_jid' || typeof association.labelId !== 'string') return;
      if (type !== 'add' && type !== 'remove') return;
      const active = type === 'add';
      const id = association.labelId;
      const alternate = identities.get(address)?.alternate;
      publishLabel({ kind: 'association', address, alternate, id, active });
      if (!alternate) {
        const mapping = connection.signalRepository?.lidMapping;
        const resolve = () => address.endsWith('@lid') ? mapping?.getPNForLID(address) : mapping?.getLIDForPN(address);
        const result = managedSession
          ? assertCurrentSocket(connection).then(() => socket !== connection || closing ? undefined : resolve())
          : resolve();
        void result?.then(value => {
          const resolved = oppositeAddress(address, directAddress(value));
          if (resolved && socket === connection && !closing) {
            persist([{ channel: 'whatsapp', address, alternate: resolved, existingOnly: true }]);
          }
        }).catch(() => {});
      }
    });
    let incomingQueue = Promise.resolve();
    connection.ev.on('messages.upsert', ({ type, messages, requestId }) => {
      const live = type === 'notify' && !requestId;
      const account = directAddress(connection.user?.id ?? state.creds.me?.id);
      if (!wantsMedia?.(account) || !live) {
        if (socket === connection && !closing) persist(messages.map(message => normalize(message, live)).filter(Boolean));
        return;
      }
      incomingQueue = incomingQueue.then(async () => {
        for (const message of messages) {
          if (socket !== connection || closing) return;
          const event = normalize(message, true);
          if (!event) continue;
          if (event.direction === 'in') {
            const content = normalizeMessageContent(message.message);
            if (content?.imageMessage || content?.videoMessage || content?.documentMessage || content?.audioMessage) {
              if (managedSession) await assertCurrentSocket(connection);
              if (socket !== connection || closing) return;
              try { event.media = await downloadIncoming(content); }
              catch { event.mediaUnavailable = true; }
            }
          }
          if (socket === connection && !closing) {
            const saved = persist([event]);
            if (managedSession) await saved;
          }
        }
      }).catch(() => console.warn('Falha ao processar mensagem recebida.'));
    });
  }

  function disconnect(detail = 'Canal pausado. A sessão salva foi preservada.') {
    if (stopping) return stopping;
    lifecycle++;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; }
    retries = 0;
    const connection = socket, session = activeSession;
    socket = undefined;
    activeSession = undefined;
    async function closeSocket() {
      try { if (typeof connection?.end === 'function') await connection.end(new Error('Canal pausado pelo usuário.')); }
      catch { /* Closing a socket must preserve the saved session even if transport is already closed. */ }
    }
    stopping = Promise.resolve().then(async () => {
      if (session) await Promise.all([closeSocket(), drainCredentials().catch(() => {})]);
      else {
        await drainCredentials().catch(() => {});
        await closeSocket();
      }
      try { await session?.close(); }
      catch { console.warn('Falha ao liberar a sessão do WhatsApp.'); }
      if (starting) await starting.catch(() => {});
    }).finally(() => { stopping = undefined; });
    setStatus({ state: 'offline', detail });
    return stopping;
  }

  return {
    disconnect,
    status: () => ({ ...status, history, savedSession: status.state === 'offline' && hasSavedSession() }),
    connect,
    account: () => status.state === 'online' ? directAddress(socket?.user?.id) : undefined,
    async changeNativeLabel(address, id, active) {
      if (status.state !== 'online' || !socket || !isDirectAddress(address)) throw new Error('Canal indisponível');
      const connection = socket;
      if (sessionStore) {
        await assertCurrentSocket(connection);
        assertOnline(connection);
      }
      const usesMapping = !address.endsWith('@lid');
      const mapped = usesMapping ? await connection.signalRepository?.lidMapping?.getLIDForPN(address) : address;
      if (sessionStore && usesMapping) await assertCurrentSocket(connection);
      assertOnline(connection);
      const jid = directAddress(mapped) ?? address;
      if (active) await connection.addChatLabel(jid, id);
      else await connection.removeChatLabel(jid, id);
      return jid;
    },
    async sendBoundText({ accountId, whatsappRecipient, body }) {
      const connection = socket;
      if (!sessionStore || !connection || status.state !== 'online' || typeof accountId !== 'string' ||
        directAddress(connection.user?.id) !== accountId || !isCanonicalWhatsAppPhoneAddress(whatsappRecipient) ||
        typeof body !== 'string' || !body.trim() || body.length > 4000 || !body.isWellFormed() || body.includes('\0')) {
        throw Object.assign(new Error('O destino de WhatsApp está indisponível.'), { code: 'WHATSAPP_OUTBOUND_UNAVAILABLE' });
      }
      await assertCurrentSocket(connection, accountId);
      assertOnline(connection);
      if (directAddress(connection.user?.id) !== accountId) throw new Error('A conta de WhatsApp mudou.');
      const wire = connection.ws;
      if (typeof wire?.on !== 'function' || typeof wire.off !== 'function') throw new Error('A confirmação de WhatsApp está indisponível.');
      const providerReference = generateMessageIDV2(accountId);
      const acknowledged = Promise.withResolvers();
      const ended = Promise.withResolvers();
      const observe = stanza => {
        const attrs = stanza?.attrs;
        if (stanza?.tag !== 'ack' || attrs?.class !== 'message' || attrs.id !== providerReference ||
          typeof attrs.from !== 'string' || directAddress(attrs.from) !== whatsappRecipient) return;
        acknowledged.resolve(!Object.hasOwn(attrs, 'error'));
      };
      const finish = () => ended.resolve(false);
      const onLifecycle = update => { if (update.connection === 'close') finish(); };
      const timer = setTimeout(finish, 8000);
      wire.on('CB:ack,class:message', observe);
      wire.on('close', finish);
      connection.ev.on('connection.update', onLifecycle);
      try {
        const sendAndConfirm = async () => {
          const { id, remoteJid, fromMe } = (await connection.sendMessage(whatsappRecipient, { text: body, linkPreview: null },
            { messageId: providerReference }))?.key ?? {};
          return id === providerReference && typeof remoteJid === 'string' && directAddress(remoteJid) === whatsappRecipient &&
            fromMe === true && await acknowledged.promise;
        };
        if (!await Promise.race([sendAndConfirm(), ended.promise])) {
          throw Object.assign(new Error('O comprovante de WhatsApp é inválido ou está ausente.'),
            { code: 'WHATSAPP_OUTBOUND_RECEIPT_INVALID' });
        }
        await assertCurrentSocket(connection, accountId);
        assertOnline(connection);
        if (directAddress(connection.user?.id) !== accountId) throw new Error('A conta de WhatsApp mudou.');
        return { accountId, whatsappRecipient, providerReference };
      } finally {
        clearTimeout(timer);
        acknowledged.resolve(false);
        wire.off('CB:ack,class:message', observe);
        wire.off('close', finish);
        connection.ev.off('connection.update', onLifecycle);
      }
    },
    async send(address, body, attachment, menu) {
      if (status.state !== 'online' || !socket || !isDirectAddress(address)) {
        throw new Error('Canal indisponível');
      }
      const connection = socket;
      if (sessionStore) {
        await assertCurrentSocket(connection);
        assertOnline(connection);
      }
      if (menu && typeof connection.relayMessage === 'function' && connection.user?.id) {
        const listMessage = {
          description: menu.prompt, buttonText: 'Ver opções',
          listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
          sections: [{ title: 'Opções', rows: menu.rows }]
        };
        const sent = generateWAMessageFromContent(address, proto.Message.fromObject({ listMessage }), {
          userJid: connection.user.id
        });
        await connection.relayMessage(address, sent.message, { messageId: sent.key.id });
        return sent.key.id;
      }
      let message = { text: body };
      if (attachment) {
        const { kind, bytes, mime, name } = attachment;
        const media = Buffer.from(bytes);
        if (kind === 'audio') message = { audio: media, mimetype: 'audio/ogg; codecs=opus', ptt: true };
        else if (kind === 'document') message = { document: media, mimetype: mime, fileName: name, caption: body };
        else message = { [kind]: media, mimetype: mime, caption: body };
      }
      const sent = await connection.sendMessage(address, message);
      if (!sent?.key?.id) throw new Error('Envio sem confirmação do adaptador');
      return sent.key.id;
    }
  };
}

async function downloadIncoming(content) {
  const mediaType = content.imageMessage ? 'image' : content.videoMessage ? 'video' : 'document';
  const item = content[mediaType + 'Message'];
  const allowed = { image: ['image/jpeg', 'image/png'], video: ['video/mp4'], document: ['application/pdf'] };
  const limit = 8 * 1024 * 1024;
  const mime = item?.mimetype?.split(';')[0];
  if (!/^\/(?![\/\\])/.test(item?.directPath ?? '') || !allowed[mediaType].includes(mime) || Number(item.fileLength) > limit) {
    throw new Error('Mídia incompatível');
  }
  const { downloadContentFromMessage } = await import('baileys');
  const stream = await downloadContentFromMessage({ ...item, url: undefined }, mediaType,
    { options: { signal: AbortSignal.timeout(15000), redirect: 'error' } });
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > limit) throw new Error('Limite de mídia');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const valid = {
    'image/jpeg': bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])),
    'image/png': bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'video/mp4': bytes.toString('ascii', 4, 8) === 'ftyp',
    'application/pdf': bytes.toString('ascii', 0, 5) === '%PDF-'
  };
  if (!valid[mime]) throw new Error('Formato de mídia incompatível');
  const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4', 'application/pdf': 'pdf' }[mime];
  return { kind: mediaType, mime, name: (item.fileName || 'Recebido.' + extension).toWellFormed().slice(0, 200), bytes };
}

function directAddress(value) {
  const address = value?.replace(/:\d+@/, '@');
  return /^\d+@(s\.whatsapp\.net|lid)$/.test(address ?? '') ? address : undefined;
}

function oppositeAddress(address, alternate) {
  return address && alternate && address.endsWith('@lid') !== alternate.endsWith('@lid') ? alternate : undefined;
}

function isDirectAddress(address) {
  return Boolean(directAddress(address));
}

function readableBody(content) {
  const text = content?.conversation || content?.extendedTextMessage?.text
    || content?.buttonsResponseMessage?.selectedDisplayText
    || content?.listResponseMessage?.title || content?.listMessage?.description || content?.templateButtonReplyMessage?.selectedDisplayText;
  if (text?.trim()) return text;
  if (content?.listResponseMessage?.singleSelectReply?.selectedRowId) return '[Opção selecionada]';
  const media = [
    ['imageMessage', 'Imagem'], ['videoMessage', 'Vídeo'], ['audioMessage', 'Áudio'],
    ['documentMessage', 'Documento'], ['stickerMessage', 'Figurinha'],
    ['contactMessage', 'Contato'], ['contactsArrayMessage', 'Contatos'],
    ['locationMessage', 'Localização'], ['liveLocationMessage', 'Localização em tempo real']
  ];
  for (const [key, label] of media) {
    const item = content?.[key];
    if (item) return item.caption ? `[${label}] ${item.caption}` : `[${label}]`;
  }
}
