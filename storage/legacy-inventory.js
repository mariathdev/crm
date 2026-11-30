import { createHash } from 'node:crypto';
import { constants, createWriteStream, lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { isLegacyChannelId } from './legacy-channel-source.js';
import { isPostgresWorkspaceId } from './postgres.js';

const workspaceSources = [
  ['inbox.sqlite', 'leads', 'messages'],
  ['channels.sqlite', 'whatsapp_channels'],
  ['ai.sqlite', 'agents'],
  ['ai-actions.sqlite', 'ai_actions'],
  ['ai-response-queue.sqlite', 'ai_response_batches'],
  ['workflows.sqlite', 'workflows'],
  ['operations.sqlite', 'op_tasks'],
  ['meeting-transcriptions.sqlite', 'transcript_requests'],
  ['email.sqlite', 'email_accounts'],
  ['integration-oauth.sqlite', 'integration_apps'],
  ['ads-conversions.sqlite', 'ads_connections']
];
const journalSuffixes = ['-wal', '-shm', '-journal'];
const identityFields = ['dev', 'ino', 'size', 'mode', 'mtimeNs', 'ctimeNs', 'nlink'];

function inventoryError(code, message) {
  return Object.assign(new Error(message), { code });
}

function changed() {
  return inventoryError('LEGACY_COPY_CHANGED', 'A cópia SQLite foi alterada durante o inventário.');
}

function invalidPath() {
  return inventoryError('LEGACY_PATH_INVALID', 'A cópia exige diretórios e arquivos locais sem redirecionamentos.');
}

function canonicalRoot(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw invalidPath();
  const path = resolve(directory);
  if (pathToFileURL(path).host) throw invalidPath();
  // Resolve Windows short names only after rejecting links in the supplied path.
  for (let current = path; ; current = dirname(current)) {
    if (!lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) throw invalidPath();
    if (dirname(current) === current) return realpathSync.native(path);
  }
}

function sameEntry(a, b) {
  if (!a || !b) return a === b;
  return identityFields.every(field => a[field] === b[field]);
}

function readEntry(path, directory) {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry) return undefined;
  if ((directory ? !entry.isDirectory() : !entry.isFile()) || relative(path, realpathSync.native(path)) !== '') {
    throw invalidPath();
  }
  return entry;
}

function createCopyGuard() {
  const observed = new Map();
  return {
    watch(path, { directory = false } = {}) {
      const entry = readEntry(path, directory);
      const previous = observed.get(path);
      if (previous && (previous.directory !== directory || !sameEntry(previous.entry, entry))) throw changed();
      if (!previous) observed.set(path, { entry, directory });
      return entry;
    },
    verify() {
      for (const [path, { entry, directory }] of observed) {
        if (!sameEntry(entry, readEntry(path, directory))) throw changed();
      }
    }
  };
}

async function checksum(path, entry, copyTo) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameEntry(entry, await file.stat({ bigint: true }))) throw changed();
    const hash = createHash('sha256');
    const stream = file.createReadStream({ autoClose: false });
    if (copyTo) {
      async function* hashAndCopy(chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          yield chunk;
        }
      }
      await pipeline(stream, hashAndCopy, createWriteStream(copyTo, { flags: 'wx', mode: 0o600 }));
    } else {
      for await (const chunk of stream) hash.update(chunk);
    }
    if (!sameEntry(entry, await file.stat({ bigint: true }))) throw changed();
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

function immutableUrl(path) {
  const url = pathToFileURL(path);
  url.searchParams.set('immutable', '1');
  return url.href;
}

function openImmutable(path) {
  return new DatabaseSync(immutableUrl(path), { readOnly: true });
}

function databaseInventory(path, expectedTables, readWorkspaces, inspectRows) {
  const database = openImmutable(path);
  try {
    database.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
    if (database.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error();
    const tables = database.prepare('PRAGMA table_list').all()
      .filter(({ schema, name }) => schema === 'main' && !name.startsWith('sqlite_'));
    if (expectedTables.some(name => !tables.some(table => table.name === name && table.type === 'table'))) throw new Error();
    // Count ordinary tables only. Views and virtual tables can evaluate external modules.
    const counts = tables.filter(({ type }) => type === 'table').map(({ name }) => {
      if (!/^[a-z][a-z0-9_]{0,79}$/.test(name)) throw new Error();
      const statement = database.prepare(`SELECT count(*) AS rows FROM main."${name}"`);
      statement.setReadBigInts(true);
      return { name, rows: statement.get().rows.toString() };
    }).sort((a, b) => a.name < b.name ? -1 : 1);
    const result = {
      sqliteVersion: database.prepare('SELECT sqlite_version() AS version').get().version,
      schemaVersion: database.prepare('PRAGMA schema_version').get().schema_version,
      userVersion: database.prepare('PRAGMA user_version').get().user_version,
      tables: counts,
      otherObjects: tables.length - counts.length
    };
    inspectRows?.(database, new Set(counts.map(table => table.name)));
    if (readWorkspaces) {
      const ids = database.prepare('SELECT id FROM auth_workspaces ORDER BY id').all().map(row => row.id);
      if (!ids.includes('default') || new Set(ids).size !== ids.length || !ids.every(isPostgresWorkspaceId)
        || counts.find(table => table.name === 'auth_owner').rows !== '1') {
        throw inventoryError('LEGACY_IDENTITY_INVALID', 'A identidade da instalação ou a lista de empresas da cópia é inválida.');
      }
      return { ...result, workspaceIds: ['default', ...ids.filter(id => id !== 'default')] };
    }
    return result;
  } finally {
    database.close();
  }
}

/** Inventaria a cópia congelada e permite uma leitura síncrona antes de verificar novamente cada hash. */
export async function inventoryLegacyCopy(directory, inspectRows) {
  const root = canonicalRoot(directory);
  const guard = createCopyGuard();
  if (!guard.watch(root, { directory: true })) throw invalidPath();
  const reportedPath = path => relative(root, path).split(sep).join('/');

  async function inspect(path, { expectedTables, scope, readWorkspaces = false, workspaceId }) {
    const file = reportedPath(path);
    const entry = guard.watch(path);
    for (const suffix of journalSuffixes) {
      const journal = guard.watch(path + suffix);
      if (journal && (suffix === '-shm' || journal.size > 0n)) {
        throw inventoryError('LEGACY_JOURNAL_PENDING', `Consolide os arquivos de controle SQLite de ${file} antes de inventariar.`);
      }
    }
    if (!entry) return { file, scope, status: 'missing' };
    if (entry.size < 100n) throw inventoryError('LEGACY_DATABASE_INVALID', `A cópia de ${file} não é um banco SQLite válido.`);
    const sha256 = await checksum(path, entry);
    if (!sameEntry(entry, readEntry(path, false))) throw changed();
    let details;
    try {
      details = databaseInventory(path, expectedTables, readWorkspaces, inspectRows && ((database, tables) => {
        inspectRows({ database, tables, file, workspaceId });
      }));
    } catch (error) {
      if (['LEGACY_IDENTITY_INVALID', 'LEGACY_INBOX_INVALID', 'LEGACY_PIPELINES_INVALID', 'LEGACY_COMMERCIAL_INVALID',
        'LEGACY_AD_CONVERSIONS_INVALID', 'LEGACY_OPERATION_TASKS_INVALID', 'LEGACY_CALENDARS_INVALID'].includes(error.code)) throw error;
      throw inventoryError('LEGACY_DATABASE_INVALID', `A cópia de ${file} não é um banco SQLite válido para este domínio.`);
    }
    if (sha256 !== await checksum(path, entry)) throw changed();
    return { file, scope, status: 'present', bytes: entry.size.toString(), sha256, ...details };
  }

  const { workspaceIds, ...identity } = await inspect(join(root, 'auth.sqlite'), {
    expectedTables: ['auth_owner', 'auth_workspaces'], scope: 'required', readWorkspaces: true
  });
  if (!workspaceIds) throw inventoryError('LEGACY_IDENTITY_MISSING', 'A cópia precisa incluir o banco de autenticação.');
  const platformDirectory = join(root, 'platform-oauth');
  guard.watch(platformDirectory, { directory: true });
  const oauth = await inspect(join(platformDirectory, 'integration-oauth.sqlite'), {
    expectedTables: ['integration_apps'], scope: 'optional'
  });
  const workspaceDirectory = join(root, 'workspaces');
  guard.watch(workspaceDirectory, { directory: true });
  const workspaces = [];
  for (const id of workspaceIds) {
    const path = id === 'default' ? root : join(workspaceDirectory, id);
    const provisioned = id === 'default' || Boolean(guard.watch(path, { directory: true }));
    const databases = [];
    for (const [file, ...tables] of workspaceSources) {
      databases.push(await inspect(join(path, file), {
        expectedTables: tables, scope: file === 'inbox.sqlite' ? 'required' : 'optional', workspaceId: id
      }));
    }
    workspaces.push({ id, provisioned, databases });
  }
  guard.verify();
  return { formatVersion: 1, installation: [identity, oauth], workspaces };
}

const operationsSource = 'operations.sqlite';
const inboxSource = 'inbox.sqlite';
const meetingRequestSource = 'meeting-transcriptions.sqlite';
const oauthSource = 'integration-oauth.sqlite';
const emailSource = 'email.sqlite';
const workflowSource = 'workflows.sqlite';
const channelSource = 'channels.sqlite';
const aiSource = 'ai.sqlite';
const actionSource = 'ai-actions.sqlite';
const aiQueueSource = 'ai-response-queue.sqlite';
const attachedSources = [[meetingRequestSource, 'meeting_requests'], [inboxSource, 'inbox'], [channelSource, 'channels'],
  [workflowSource, 'workflows'], [actionSource, 'ai_actions'], [aiQueueSource, 'ai_queue'], [operationsSource, 'operations']];

function channelSessionPresence(guard, workspaceDirectory, id) {
  if (!isLegacyChannelId(id)) return 'unverified';
  const layout = id === 'primary' ? ['whatsapp-session'] : ['whatsapp-channels', id, 'session'];
  let path = workspaceDirectory;
  try {
    for (const folder of layout) {
      path = join(path, folder);
      if (!guard.watch(path, { directory: true })) return 'missing';
    }
    const entry = guard.watch(join(path, 'creds.json'));
    if (!entry) return 'missing';
    return entry.nlink === 1n && entry.size > 0n ? 'present_unverified' : 'unverified';
  } catch (error) {
    if (error?.code === 'LEGACY_PATH_INVALID') return 'unverified';
    throw error;
  }
}

async function inspectAcceptedSources(directory, workspaceId, sources, inspect,
  { installation = false, primary = operationsSource, inspectSessions = false, recheckSources = inspectSessions } = {}) {
  if ((!installation && !isPostgresWorkspaceId(workspaceId)) || typeof inspect !== 'function') throw invalidPath();
  const root = canonicalRoot(directory);
  const guard = createCopyGuard();
  guard.watch(root, { directory: true });
  const base = installation ? join(root, 'platform-oauth') : workspaceId === 'default' ? root : join(root, 'workspaces', workspaceId);
  if (installation) guard.watch(base, { directory: true });
  else if (base !== root) {
    guard.watch(join(root, 'workspaces'), { directory: true });
    guard.watch(base, { directory: true });
  }
  const files = [];
  for (const [name, accepted] of sources) {
    const path = join(base, name);
    const missing = recheckSources && accepted?.status === 'missing';
    if ((!missing && accepted?.status !== 'present') || relative(root, path).split(sep).join('/') !== accepted.file) throw invalidPath();
    const entry = guard.watch(path);
    for (const suffix of journalSuffixes) {
      const journal = guard.watch(path + suffix);
      if (journal && (suffix === '-shm' || journal.size > 0n)) throw changed();
    }
    if (missing) {
      if (entry) throw changed();
      continue;
    }
    if (!entry || entry.size.toString() !== accepted.bytes) throw changed();
    files.push({ name, path, entry, sha256: accepted.sha256 });
  }

  const scratch = await mkdtemp(join(tmpdir(), { [oauthSource]: 'follow-crm-oauth-read-', [emailSource]: 'follow-crm-email-read-' }[primary]
    ?? 'follow-crm-operation-read-'));
  try {
    for (const { name, path, entry, sha256 } of files) {
      if (await checksum(path, entry, join(scratch, name)) !== sha256) throw changed();
    }
    guard.verify();
    const names = new Set(files.map(({ name }) => name));
    const database = names.has(primary) ? openImmutable(join(scratch, primary)) : new DatabaseSync(':memory:');
    let active = true;
    try {
      database.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
      for (const [name, schema] of attachedSources) {
        if (name !== primary && names.has(name)) {
          database.prepare(`ATTACH DATABASE ? AS ${schema}`).run(immutableUrl(join(scratch, name)));
        }
      }
      const session = inspectSessions ? id => {
        if (!active) throw invalidPath();
        return channelSessionPresence(guard, base, id);
      } : undefined;
      const result = await inspect(database, session);
      if (recheckSources) guard.verify();
      return result;
    } finally { active = false; database.close(); }
  } finally {
    try {
      const results = await Promise.allSettled(files.map(({ name }) => unlink(join(scratch, name))));
      const failed = results.find(result => result.status === 'rejected' && result.reason.code !== 'ENOENT');
      if (failed) throw failed.reason;
    } finally { await rmdir(scratch); }
  }
}

/** Give a private page reader a local snapshot whose bytes match the accepted operations file. */
export function inspectAcceptedLegacyOperations(directory, workspaceId, accepted, inspect) {
  return inspectAcceptedSources(directory, workspaceId, [[operationsSource, accepted]], inspect);
}

/** Attach only verified snapshots. Request and archive text can be compared within SQLite. */
export function inspectAcceptedLegacyMeetingSources(directory, workspaceId, { operations, requests }, inspect) {
  const sources = [[operationsSource, operations], [meetingRequestSource, requests]].filter(([, source]) => source?.status === 'present');
  return inspectAcceptedSources(directory, workspaceId, sources, inspect);
}

/** A null workspace selects the installation vault rather than a workspace vault. */
export function inspectAcceptedLegacyOAuth(directory, workspaceId, accepted, inspect) {
  return inspectAcceptedSources(directory, workspaceId, [[oauthSource, accepted]], inspect,
    { installation: workspaceId === null, primary: oauthSource });
}

/** Open the frozen workspace mail database without opening its credential key. */
export function inspectAcceptedLegacyEmail(directory, workspaceId, accepted, inspect) {
  return inspectAcceptedSources(directory, workspaceId, [[emailSource, accepted]], inspect, { primary: emailSource });
}

/** Open a verified inbox snapshot for contact-link evidence. */
export function inspectAcceptedLegacyInbox(directory, workspaceId, accepted, inspect, { allowMissing = false } = {}) {
  return inspectAcceptedSources(directory, workspaceId, [[inboxSource, accepted]], inspect, {
    primary: inboxSource, recheckSources: allowMissing
  });
}

/** Compare workflow references against only the accepted inbox and channel files of that workspace. */
export function inspectAcceptedLegacyWorkflowSources(directory, workspaceId, { workflow, inbox, channels }, inspect) {
  const sources = [[workflowSource, workflow], [inboxSource, inbox], [channelSource, channels]].filter(([, source]) => source?.status === 'present');
  return inspectAcceptedSources(directory, workspaceId, sources, inspect, { primary: workflowSource });
}

/** Read the frozen channel and inbox databases and observe only metadata of session files. */
export function inspectAcceptedLegacyChannelSources(directory, workspaceId, { channels, inbox }, inspect, { observeSessions = true } = {}) {
  return inspectAcceptedSources(directory, workspaceId, [[channelSource, channels], [inboxSource, inbox]], inspect,
    { primary: channelSource, inspectSessions: observeSessions, recheckSources: true });
}

/** Compare frozen AI, workflow and contact evidence within one accepted workspace. */
export function inspectAcceptedLegacyAiSources(directory, workspaceId, { ai, actions, queue, workflow, inbox, channels }, inspect) {
  const files = [[aiSource, ai], [actionSource, actions], [aiQueueSource, queue], [workflowSource, workflow],
    [inboxSource, inbox], [channelSource, channels]];
  return inspectAcceptedSources(directory, workspaceId, files, inspect, { primary: aiSource, recheckSources: true });
}

/** Open only the frozen configuration and reference catalogs required by the agent archive. */
export function inspectAcceptedLegacyAiConfiguration(directory, workspaceId, { ai, actions, inbox }, inspect) {
  return inspectAcceptedSources(directory, workspaceId, [[aiSource, ai], [actionSource, actions], [inboxSource, inbox]], inspect,
    { primary: aiSource, recheckSources: true });
}

/** Open the accepted AI provider database without opening a local custody key. */
export function inspectAcceptedLegacyAiProviders(directory, workspaceId, accepted, inspect) {
  return inspectAcceptedSources(directory, workspaceId, [[aiSource, accepted]], inspect, { primary: aiSource, recheckSources: true });
}

/** Bind action definitions and calendar coordinates from the same manifest. */
export function inspectAcceptedLegacyAiActionSources(directory, workspaceId, { actions, operations }, inspect) {
  return inspectAcceptedSources(directory, workspaceId, [[actionSource, actions], [operationsSource, operations]], inspect,
    { primary: null, recheckSources: true });
}

export function inspectAcceptedLegacyAiActionHistory(directory, workspaceId, actions, inspect) {
  return inspectAcceptedSources(directory, workspaceId, [[actionSource, actions]], inspect, { primary: actionSource, recheckSources: true });
}
