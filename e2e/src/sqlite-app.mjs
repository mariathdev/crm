// Fallback backend for machines where Docker is not reachable (a sandboxed agent shell): the server's SQLite
// characterization mode (the one tests/smoke/rotas.mjs uses), on its own port and a throwaway data folder.
// Usage: node e2e/src/sqlite-app.mjs <repo> <port> <data-dir> <login-file>
// Seeds a synthetic owner (random password, written only to <login-file>, mode 600, in the same 4-line shape as
// the Docker preview's login.txt) plus three demo leads, then runs src/server.js in the foreground.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const [repo, port, data, loginFile] = process.argv.slice(2);
if (!repo || !port || !data || !loginFile) throw new Error('usage: sqlite-app.mjs <repo> <port> <data-dir> <login-file>');
const owner = 'demonstracao@crm.example.test';
const password = randomBytes(24).toString('base64url');
mkdirSync(data, { recursive: true, mode: 0o700 });

const seed = `
import { createAuth } from './src/auth/index.js';
import { openCrm } from './src/crm.js';
import { join } from 'node:path';
let raw = ''; for await (const part of process.stdin) raw += part;
const input = JSON.parse(raw);
const auth = createAuth({ directory: input.directory, ownerEmail: input.owner });
const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const setup = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
auth.setup({ email: input.owner, password: input.password, token: setup }, req);
const crm = openCrm(join(input.directory, 'inbox.sqlite'), { externalAutomations: true });
for (const [i, name] of ['Empresa Aurora', 'Estúdio Maré', 'Oficina do Horizonte'].entries())
  crm.captureLead({ channel: 'whatsapp', address: '55119000000' + i + '@s.whatsapp.net', name, email: 'lead' + i + '@example.test', traffic: { utm_source: 'Google' } });
console.log('seeded');
`;
const env = { ...process.env, DATA_DIR: data, PORT: String(port), WHATSAPP_ENABLED: process.env.CRM_E2E_WHATSAPP === '1' ? '1' : '0', CRM_LEGACY_SQLITE_CHARACTERIZATION: '1',
  CRM_OWNER_EMAIL: owner };
const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', seed], { cwd: repo, env, input: JSON.stringify({ directory: data, owner, password }), encoding: 'utf8' });
if (seeded.status !== 0) {
  process.stderr.write(seeded.stderr);
  throw new Error('sqlite-app: seeding the synthetic owner failed');
}
mkdirSync(dirname(loginFile), { recursive: true, mode: 0o700 });
writeFileSync(loginFile, ['Prévia sintética SQLite', `http://127.0.0.1:${port}/login`, owner, password, ''].join('\n'), { mode: 0o600 });
const child = spawn(process.execPath, ['src/server.js'], { cwd: repo, env, stdio: ['ignore', 'inherit', 'inherit'] });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill('SIGTERM'));
child.on('exit', (code) => process.exit(code ?? 0));
