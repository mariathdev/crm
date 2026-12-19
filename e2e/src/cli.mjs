// The Playwright side of crm-e2e: run <flow>, login and aria. The bash command (crm-e2e) sets the environment:
// STATE (this card's state folder), E2E (the e2e folder), REPO (the checkout served), BASE_URL (the app on its own
// port), LOGIN_FILE (the synthetic owner's login.txt the app wrote) and CHROMIUM (optional browser binary).
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readJson, writeRun, printSummary, newEvidenceDir, recorder, runFlow } from './core.mjs';

const { STATE, E2E, REPO, BASE_URL, LOGIN_FILE, CHROMIUM } = process.env;
const BASE = new URL(BASE_URL).origin;
const AUTH_FILE = join(STATE, 'auth.json'); // the browser's cookies after sign-in (git-ignored, under state/)
const AS_FILE = join(STATE, 'as.json'); // who the runs act as: { email } (the password stays in memory or in login.txt)

// /api/events is the app's server-sent event stream: always open, so it is not an API call to wait for
const isApi = (url) => url.startsWith(BASE + '/api/') && !url.startsWith(BASE + '/api/events');
const apiPath = (url) => url.slice(BASE.length);

// The synthetic owner the app wrote on start: 4 lines, title, login address, e-mail, password.
export function owner() {
  if (!existsSync(LOGIN_FILE)) throw new Error(`no login file at ${LOGIN_FILE}: the app is not started (crm-e2e start)`);
  const [, url, email, password] = readFileSync(LOGIN_FILE, 'utf8').split(/\r?\n/);
  if (!email || !password) throw new Error(`${LOGIN_FILE} does not hold an e-mail and a password`);
  return { url, email, password };
}

async function launch({ headed = false, fresh = false } = {}) {
  const browser = await chromium.launch({ executablePath: CHROMIUM || undefined, headless: !headed });
  const storageState = !fresh && existsSync(AUTH_FILE) ? AUTH_FILE : undefined;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', storageState });
  context.setDefaultTimeout(15_000);
  const page = await context.newPage();
  page.on('crash', () => console.log('    ⚠ the page (renderer) crashed'));
  let closing = false;
  browser.on('disconnected', () => closing || console.log('    ⚠ the browser went away'));
  const close = context.close.bind(context);
  context.close = async () => { closing = true; await close().catch(() => {}); await browser.close().catch(() => {}); };
  return { context, page };
}

const shellReady = (page) => page.waitForSelector('html[data-access-ready="true"] #sidebar', { timeout: 20_000 });

// Signs the page in as `who` ({ email, password }, the owner by default): reuses the saved cookies when they still
// open the app shell, otherwise fills the /login form. Fails clearly on a second-factor step (owner MFA on).
async function signInAs(page, rec, who) {
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  const signedAs = await page.evaluate(() => window.crmAccess?.user?.()?.email ?? window.crmSessionUser?.()?.email ?? null).catch(() => null);
  if (!page.url().includes('/login') && (await shellReady(page).then(() => true, () => false))) {
    const current = signedAs ?? (await page.evaluate(() => window.crmAccess?.user?.()?.email ?? null).catch(() => null));
    if (!current || current.toLowerCase() === who.email.toLowerCase()) return;
    await page.context().clearCookies();
    await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
  }
  if (!page.url().includes('/login')) await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
  await page.locator('#access-email').waitFor({ state: 'visible' });
  await page.locator('#access-email').fill(who.email);
  await page.locator('#access-password').fill(who.password);
  await page.locator('#access-submit').click();
  // the first of: left /login, a second-factor step, an error message (a branch that fails just never wins)
  const never = () => new Promise(() => {});
  const outcome = await Promise.race([
    page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20_000 }).then(() => 'in', never),
    page.locator('input[id^="mfa-code-"]').or(page.getByText('Confirme seu acesso')).first().waitFor({ timeout: 20_000 }).then(() => 'mfa', never),
    page.locator('#access-message').filter({ hasText: /\S/ }).waitFor({ timeout: 20_000 }).then(() => 'error', never),
    page.waitForTimeout(21_000).then(() => 'timeout'),
  ]);
  if (outcome === 'mfa') throw new Error('sign-in asks for a second factor (CRM_REQUIRE_PRIVILEGED_MFA): the harness signs in with e-mail and password only');
  if (outcome === 'error') throw new Error(`sign-in refused: ${(await page.locator('#access-message').innerText()).trim()}`);
  if (outcome !== 'in') throw new Error(`sign-in did not leave /login (still at ${page.url()})`);
  await shellReady(page);
  await rec?.quiet();
  await page.context().storageState({ path: AUTH_FILE });
}

const actingAs = () => readJson(AS_FILE, null)?.email ?? owner().email;
let password = null; // a non-owner's password, given to t.as in the same run
const currentUser = () => {
  const o = owner();
  const email = actingAs();
  return email === o.email ? o : { email, password };
};

async function apiCall(context, method, path, body) {
  const res = await context.request.fetch(BASE + (path.startsWith('/api') ? path : '/api' + path), {
    method: method.toUpperCase(),
    headers: { Origin: BASE, Accept: 'application/json', ...(method.toUpperCase() !== 'GET' && { 'Idempotency-Key': `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}` }) },
    data: body,
    failOnStatusCode: false,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status(), json, text };
}

// What a --before run sees: the checkout's commit plus its uncommitted changes outside e2e/ and tests/.
function beforeKey() {
  const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const keep = (f) => f && !/^(e2e|tests)\//.test(f);
  const head = git('rev-parse', 'HEAD').trim();
  const changed = git('diff', 'HEAD', '--name-only').split('\n').filter(keep);
  const untracked = git('ls-files', '--others', '--exclude-standard').split('\n').filter(keep);
  if (!changed.length && !untracked.length) return { code: head, as: actingAs() };
  const h = createHash('sha256').update(changed.length ? git('diff', 'HEAD', '--', ...changed) : '');
  for (const f of untracked) h.update(`\0${f}\0`).update(existsSync(join(REPO, f)) ? readFileSync(join(REPO, f)) : '');
  return { code: `${head}+${h.digest('hex').slice(0, 12)}`, as: actingAs() };
}

const APP = {
  cli: 'crm-e2e',
  taskFile: 'task',
  frontend: BASE,
  recorderOptions: { isApi, apiPath },
  launch: (options) => launch(options),
  signIn: (page, rec) => signInAs(page, rec, currentUser()),
  check: (file) => {
    const src = readFileSync(file, 'utf8');
    if (/127\.0\.0\.1:4211|localhost:4211/.test(src)) throw new Error('the flow names the preview port 4211: use t.base (each card has its own port)');
  },
  tools: ({ page, rec }) => ({
    base: BASE,
    owner: () => owner(),
    // t.as(email, password) signs in as another user for the rest of the run; t.as('owner') goes back
    as: async (email, pass) => {
      const o = owner();
      const who = !email || email === 'owner' || email === o.email ? o : { email, password: pass };
      if (!who.password) throw new Error(`t.as(${email}): give the password too`);
      password = who === o ? null : who.password;
      writeFileSync(AS_FILE, JSON.stringify({ email: who.email }));
      await page.context().clearCookies();
      await signInAs(page, rec, who);
    },
    // t.api(method, path, body): the CRM API with the signed-in cookies (path with or without /api)
    api: (method, path, body) => apiCall(page.context(), method, path, body),
    // t.menu(id or label): opens a screen from the side menu, the only way the UI changes screens
    menu: async (target) => {
      const item = target.startsWith('#') ? page.locator(`#sidebar ${target}`) : page.locator('#sidebar button.nav-item', { hasText: target }).first();
      if (await page.locator('#nav-toggle').isVisible().catch(() => false) && !(await item.isVisible())) await page.locator('#nav-toggle').click();
      await item.click();
      await rec.quiet();
    },
  }),
  summary: () => ({ as: actingAs(), base: BASE }),
  beforeKey,
};

async function cmdLogin(...rest) {
  rmSync(AUTH_FILE, { force: true });
  const { context, page } = await launch({ headed: rest.includes('--headed'), fresh: true });
  const rec = recorder(page, APP.recorderOptions);
  const dir = newEvidenceDir('login', APP.taskFile);
  try {
    await APP.signIn(page, rec);
    await page.screenshot({ path: join(dir, '01-signed-in.png'), fullPage: true });
    const summary = writeRun(dir, rec, { base: BASE, as: actingAs(), url: page.url(), ok: true });
    console.log(`  signed in as ${actingAs()} at ${BASE} (cookies saved for the next runs)`);
    printSummary(dir, summary);
  } finally {
    await context.close();
  }
}

// crm-e2e aria [#nav-id]: the roles and accessible names of a screen, to write locators before the first run
async function cmdAria(target = '#nav-inbox') {
  const { context, page } = await launch();
  const rec = recorder(page, APP.recorderOptions);
  const dir = newEvidenceDir(`aria-${target.replace(/[^a-z0-9]+/gi, '-')}`.replace(/-$/, ''), APP.taskFile);
  try {
    await APP.signIn(page, rec);
    await APP.tools({ page, rec }).menu(target);
    const aria = await page.locator('main, body').first().ariaSnapshot();
    const file = join(dir, 'page.aria.yml');
    writeFileSync(file, `# ${target} as ${actingAs()}\n${aria}\n`);
    const lines = aria.split('\n');
    console.log(lines.length <= 80 ? aria : `${lines.slice(0, 80).join('\n')}\n  … ${lines.length - 80} more lines: ${file}`);
  } finally {
    await context.close();
  }
}

const [cmd, ...args] = process.argv.slice(2);
const commands = { login: cmdLogin, run: (flow, ...rest) => runFlow(flow, rest, APP), aria: cmdAria };
try {
  if (!commands[cmd]) throw new Error(`unknown command ${cmd}`);
  await commands[cmd](...args);
} catch (e) {
  console.error(`crm-e2e: ${e.stderr?.toString().trim() || e.message || e}`);
  process.exitCode = 1;
}
