// wa-probe: opens a throwaway WhatsApp Web socket (no credentials) and reports whether a QR arrives or the socket
// closes first (and with which code). Usage: node e2e/src/wa-probe.mjs [default|latest|x.y.z]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import makeSocket, { Browsers, useMultiFileAuthState, fetchLatestWaWebVersion } from 'baileys';

const mode = process.argv[2] || 'default';
const dir = mkdtempSync(join(tmpdir(), 'wa-probe-'));
const { state } = await useMultiFileAuthState(dir);
let version;
if (mode === 'latest') version = (await fetchLatestWaWebVersion({})).version;
else if (/^\d+\.\d+\.\d+$/.test(mode)) version = mode.split('.').map(Number);
const sock = makeSocket({ auth: state, browser: Browsers.macOS('Chrome'), connectTimeoutMs: 12000, ...(version && { version }),
  logger: { level: 'silent', child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {} } });
const done = (text) => { console.log(`mode=${mode} version=${version ?? 'package default'} -> ${text}`); try { sock.end(undefined); } catch {} rmSync(dir, { recursive: true, force: true }); process.exit(0); };
sock.ev.on('connection.update', ({ qr, connection, lastDisconnect }) => {
  if (qr) done('QR received');
  if (connection === 'close') done(`closed before QR, code ${lastDisconnect?.error?.output?.statusCode ?? 'none'}`);
});
setTimeout(() => done('timeout, no QR and no close'), 25000);
