// The flow runner of crm-e2e that does not depend on the CRM: run folders and their summaries, the network recorder,
// the flow runner (`run`, with --red, --only and --before reuse) with its failed-step aria excerpts, `t.shot` and `t.design`.
// cli.mjs imports it and adds what the CRM needs (launch, sign-in from login.txt, t.as, t.api, t.menu).
// Reads STATE and E2E from the environment, as both CLIs do.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const { STATE } = process.env;
const PROFILE = join(STATE, 'profile');

export const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

export function markRun(dir, name) {
  const link = join(dirname(dir), name);
  rmSync(link, { force: true });
  symlinkSync(basename(dir), link);
  console.log(`  ${name}: ${link} -> ${basename(dir)}`);
}

// The pid of a browser still holding the profile, or null.
export function profileBusy() {
  try {
    const pid = Number(readlinkSync(join(PROFILE, 'SingletonLock')).split('-').pop());
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

// A zoom saved in the profile (Ctrl+/- during a headed login) shrinks the 1440x900 viewport and clips element shots.
export function resetSavedZoom() {
  const prefsFile = join(PROFILE, 'Default', 'Preferences');
  if (!existsSync(prefsFile)) return;
  const prefs = JSON.parse(readFileSync(prefsFile, 'utf8'));
  const partition = prefs.partition ?? {};
  if (!partition.per_host_zoom_levels && partition.default_zoom_level === undefined) return;
  delete partition.per_host_zoom_levels;
  delete partition.default_zoom_level;
  writeFileSync(prefsFile, JSON.stringify(prefs));
}

export function writeRun(dir, rec, extra) {
  writeFileSync(join(dir, 'network.jsonl'), rec.net.map((n) => JSON.stringify(n)).join('\n'));
  writeFileSync(join(dir, 'console.jsonl'), rec.console.map((n) => JSON.stringify(n)).join('\n'));
  const summary = { ...extra, ...rec.problems(), apiCalls: rec.net.length };
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
  return summary;
}

export function printSummary(dir, summary) {
  console.log(`  api calls: ${summary.apiCalls}   5xx/failed: ${summary.failed.length}   4xx: ${summary.rejected.length}   aborted GETs (not errors): ${summary.aborted.length}   page errors: ${summary.errors.length}`);
  for (const f of [...summary.failed, ...summary.rejected].slice(0, 15)) console.log(`    ${f.status} ${f.method} ${f.path}`);
  for (const e of summary.errors.slice(0, 5)) console.log(`    page error: ${e.split('\n')[0]}`);
  const files = readdirSync(dir).filter((f) => /\.(png|aria\.yml)$/.test(f)).sort();
  if (files.length) console.log(`  files:\n${files.map((f) => `    ${join(dir, f)}`).join('\n')}`);
  console.log(`  evidence: ${dir}  (also ${join(dirname(dir), 'last')})`);
}

// Outbound calls the egress guard (or the browser reroute) refused, written after `offset` bytes of blocked.jsonl.
export function blockedSize() {
  try { return readFileSync(join(STATE, 'blocked.jsonl')).length; } catch { return 0; }
}
export function printBlockedSince(offset) {
  let lines = [];
  try { lines = readFileSync(join(STATE, 'blocked.jsonl')).subarray(offset).toString().split('\n').filter(Boolean); } catch {}
  if (!lines.length) return console.log('  blocked outbound calls: none');
  console.log(`  blocked outbound calls: ${lines.length} (the code tried to write to an outside service: report it)`);
  for (const l of lines.slice(-10)) {
    let e = {};
    try { e = JSON.parse(l); } catch {}
    console.log(`    ${e.method ?? ''} ${e.url ?? e.host ?? e.path ?? l.slice(0, 160)}${e.reason ? `  (${e.reason})` : ''}`);
  }
}

// The lines of a failed step's aria snapshot that matter for its error: the whole page when it is short,
// otherwise the lines naming the locator's role or quoted text, so the locator can be fixed without opening the file.
export function ariaExcerpt(aria, error, max = 25) {
  const lines = aria.split('\n');
  if (lines.length <= max + 5) return lines.map((l, i) => [i + 1, l]);
  const waiting = (String(error).match(/waiting for (.+)/) ?? [])[1] ?? String(error).split('\n')[0];
  const quoted = [...waiting.matchAll(/(['"`])((?:(?!\1).)+)\1/g)].map((m) => m[2]);
  const roles = new Set([...waiting.matchAll(/getByRole\(\s*['"]([\w-]+)['"]/g)].map((m) => m[1]));
  const phrases = quoted.filter((q) => !roles.has(q)).map((q) => q.toLowerCase());
  const words = [...new Set(phrases.flatMap((q) => q.split(/[^\p{L}\p{N}]+/u)).filter((w) => w.length >= 3))];
  const scored = lines.map((l, i) => {
    const low = l.toLowerCase();
    let score = 0;
    for (const ph of phrases) if (low.includes(ph)) score += 4;
    for (const w of words) if (low.includes(w)) score += 1;
    if ([...roles].some((r) => new RegExp(`^\\s*- ${r}\\b`).test(l))) score += 2;
    return [score, i];
  }).filter(([score]) => score > 0).sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, max).map(([, i]) => i).sort((a, b) => a - b);
  return (scored.length ? scored : lines.slice(0, max).map((_, i) => i)).map((i) => [i + 1, lines[i]]);
}

// Boxes of `mark` (a locator or an array of them) in the screenshot's pixels, for the evidence sheet: [x, y, width, height].
// Origin: the focused element, the page top (full page) or the window. A locator matching nothing adds no box.
export async function markBoxes(page, mark, focus, fullPage) {
  if (!mark) return [];
  const origin = focus ? await focus.boundingBox() : { x: 0, y: 0 };
  const [scrollX, scrollY, ratio] = await page.evaluate(() => [window.scrollX, window.scrollY, window.devicePixelRatio]);
  const shift = fullPage ? [scrollX, scrollY] : [0, 0];
  const boxes = [];
  for (const locator of [mark].flat()) {
    for (const element of await locator.all()) {
      const box = await element.boundingBox();
      if (box && box.width && box.height) boxes.push([box.x - origin.x + shift[0], box.y - origin.y + shift[1], box.width, box.height].map((v) => Math.round(v * ratio)));
    }
  }
  return boxes;
}

const LOADING = '[role=progressbar], [aria-busy=true], .MuiSkeleton-root, .MuiCircularProgress-root, .MuiLinearProgress-root';

// Network quiet (rec.quiet), then no finite animation running (a dialog or drawer sliding in) and no visible loading
// indicator, twice in a row; infinite animations (spinners) count only through the indicator check. A determinate
// progress bar (aria-valuenow, MUI's -determinate) shows a value, not loading, so it never counts (the Painel do time
// has one on screen all the time). Returns true, or false with settle.busy naming what kept the page busy.
export async function settle(page, rec, timeout = 8000) {
  await rec.quiet();
  const deadline = Date.now() + timeout;
  let calm = 0;
  let busy = [];
  while (Date.now() < deadline) {
    busy = await page.evaluate((loading) => {
      const name = (n) => {
        if (!n || !n.tagName) return 'the document';
        const cls = (n.getAttribute('class') ?? '').split(/\s+/).find((c) => /^Mui|^[a-z]/i.test(c));
        const label = n.getAttribute('aria-label') ?? n.getAttribute('role');
        return `<${n.tagName.toLowerCase()}${cls ? `.${cls}` : ''}${label ? ` "${label}"` : ''}>`;
      };
      const determinate = (n) => n.hasAttribute('aria-valuenow') || /\bMui(Linear|Circular)Progress-determinate\b/.test(n.getAttribute('class') ?? '');
      const moving = document.getAnimations()
        .filter((a) => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)
        .map((a) => `animation ${a.animationName ?? a.id ?? ''} on ${name(a.effect?.target)}`.replace(/ {2,}/g, ' '));
      const indicators = [...document.querySelectorAll(loading)]
        .filter((n) => !determinate(n) && n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden')
        .map(name);
      return [...moving, ...indicators];
    }, LOADING).catch(() => []);
    if (busy.length === 0 && ++calm >= 2) return true;
    if (busy.length > 0) calm = 0;
    await page.waitForTimeout(150);
  }
  settle.busy = [...new Set(busy)];
  return false;
}

// `t.shot`: <dir>/<NN>-<name>.png plus its row in shots.json, which `<e2e> evidence sheet` reads.
//   tester: a print for QA: `app.hide` (run in the page, returns how many things it hid) hides the harness's traces
//     (impersonation marks, dev overlays) and `app.style` is passed to the screenshot; both are undone after it.
//   focus: shoot only this locator (scrolled into view). viewport: only what the user sees (a fixed overlay comes
//     out stitched mid-page in a full-page capture). settle: false shoots at once (a transient state on purpose).
//   wholePage: keep a full-page capture while a dialog is open (by default the shot focuses the topmost open dialog,
//     since a modal over a long page shrinks to an unreadable strip on the evidence sheet).
//   label / scenario / expected (in the testers' language), mark, same: as the card skills' prints.md says.
export async function shoot(page, rec, { dir, index, name, app = {} }, { tester = false, focus, label, viewport = false, settle: wait = true, mark, scenario, expected, same = false, wholePage = false } = {}) {
  if (wait && !(await settle(page, rec))) {
    const what = settle.busy ?? [];
    console.log(`    ⚠ shot ${name}: the page was still loading or animating after 8 s${what.length ? `: ${what.slice(0, 3).join(', ')}${what.length > 3 ? ` and ${what.length - 3} more` : ''}` : ''}`);
  }
  if (!focus && !viewport && !wholePage) {
    const dialogs = page.locator('[role="dialog"]:visible, [aria-modal="true"]:visible');
    if (await dialogs.count()) {
      focus = dialogs.last();
      console.log(`    shot ${name}: a dialog is open, so the shot is the dialog (wholePage: true for the whole page)`);
    }
  }
  const file = join(dir, `${String(index).padStart(2, '0')}-${name}.png`);
  const style = tester ? app.style : undefined;
  const hidden = tester && app.hide ? await page.evaluate(app.hide) : 0;
  let marks = [];
  try {
    if (focus) await focus.scrollIntoViewIfNeeded();
    marks = await markBoxes(page, mark, focus, !focus && !viewport);
    if (focus) await focus.screenshot({ path: file, style });
    else await page.screenshot({ path: file, fullPage: !viewport, style });
  } finally {
    if (hidden) await page.evaluate(() => {
      document.querySelectorAll('[data-e2e-display]').forEach((n) => { n.style.removeProperty('display'); n.style.display = n.dataset.e2eDisplay; delete n.dataset.e2eDisplay; });
      (window.__e2eTexts ?? []).forEach(([t, v]) => { t.nodeValue = v; });
      window.__e2eTexts = [];
    });
  }
  const manifest = join(dir, 'shots.json');
  const list = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : [];
  list.push({ file: basename(file), name, label: label ?? null, tester, width: page.viewportSize()?.width ?? null, marks, scenario: scenario ?? null, expected: expected ?? null, same });
  writeFileSync(manifest, JSON.stringify(list, null, 2));
  return file;
}

// `t.design`: one changed element against its Figma node, for card-verify's design check (card-common/design.md).
// Shoots the element alone, reads its computed styles, compares them with the Figma values the run read from the node
// and puts the node's picture above the shot. Everything goes in <task>/design/, beside the run folders and never on
// the evidence sheet: <name>-app.png, <name>-side.png and <name>.json (both sides' values and the differences).
//   figma: { node, file, frame, picture (the node's PNG), fill, stroke: null | { color, width }, radius, padding, gap,
//     fontSize, fontWeight, color, lineHeight, fontFamily }: only the keys given are compared; fill and stroke null mean
//     none. { node, missing: '<why>' } when the node can't be found: recorded and said, not compared.
//   text: the locator whose text styles count (fontSize…fontFamily) when the element's text sits in a child.
//   deliberate: { <key>: '<reason>' } a difference kept on purpose (an RF that requires it): recorded, not failed.
// Throws on any other difference, so the step fails until it is fixed or declared.
const DESIGN_KEYS = ['fill', 'stroke', 'radius', 'padding', 'gap', 'fontSize', 'fontWeight', 'color', 'lineHeight', 'fontFamily'];

// '#abc', '#aabbcc', 'rgb(…)', 'rgba(…, a)' as '#aabbcc'; transparent (or alpha 0) as null.
export function hex(css) {
  if (css == null || css === 'none' || css === 'transparent') return null;
  const s = String(css).trim();
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${[...s.slice(1)].map((c) => c + c).join('')}`.toLowerCase();
  if (/^#[0-9a-f]{8}$/i.test(s)) return /00$/.test(s) ? null : s.slice(0, 7).toLowerCase();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  const m = s.match(/rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/);
  if (!m) return s.toLowerCase();
  const alpha = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  if (alpha === 0) return null;
  return `#${m.slice(1, 4).map((n) => Math.round(+n).toString(16).padStart(2, '0')).join('')}`;
}
const px = (v) => (v == null || v === 'normal' ? 0 : parseFloat(v));
const four = (v) => (Array.isArray(v) ? (v.length === 2 ? [v[0], v[1], v[0], v[1]] : v) : [v, v, v, v]).map(Number);
const near = (a, b, tol = 0.5) => Math.abs(Number(a) - Number(b)) <= tol;
const sameColor = (a, b) => {
  const [x, y] = [hex(a), hex(b)];
  if (!x || !y || !/^#[0-9a-f]{6}$/.test(x) || !/^#[0-9a-f]{6}$/.test(y)) return x === y;
  return [1, 3, 5].every((i) => Math.abs(parseInt(x.slice(i, i + 2), 16) - parseInt(y.slice(i, i + 2), 16)) <= 2);
};
const strokeText = (s) => (s ? `${s.width ?? 1}px ${hex(s.color)}` : 'none');

// The element's styles in Figma's terms: fill, stroke (the widest visible side), corner radii, padding, gap, text.
async function appStyles(locator, text) {
  const box = await locator.evaluate((el) => {
    const s = getComputedStyle(el);
    const sides = ['top', 'right', 'bottom', 'left'].map((d) => ({ width: parseFloat(s[`border-${d}-width`]), style: s[`border-${d}-style`], color: s[`border-${d}-color`] }));
    return {
      fill: s.backgroundColor, sides,
      radius: ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map((c) => s[`border-${c}-radius`]),
      padding: ['top', 'right', 'bottom', 'left'].map((d) => s[`padding-${d}`]),
      gap: s.rowGap,
    };
  });
  const type = await (text ?? locator).evaluate((el) => {
    const s = getComputedStyle(el);
    return { fontSize: s.fontSize, fontWeight: s.fontWeight, color: s.color, lineHeight: s.lineHeight, fontFamily: s.fontFamily };
  });
  const seen = box.sides.filter((d) => d.width > 0 && !['none', 'hidden'].includes(d.style) && hex(d.color));
  const widest = [...seen].sort((a, b) => b.width - a.width)[0];
  return {
    fill: hex(box.fill),
    stroke: widest ? { color: hex(widest.color), width: widest.width, sides: seen.length } : null,
    radius: box.radius.map(px), padding: box.padding.map(px), gap: px(box.gap),
    fontSize: px(type.fontSize), fontWeight: Number(type.fontWeight), color: hex(type.color),
    lineHeight: type.lineHeight === 'normal' ? 'normal' : px(type.lineHeight), fontFamily: type.fontFamily,
  };
}

// The keys `figma` gives whose app value differs: [{ key, figma, app }].
export function designDiff(figma, app) {
  const out = [];
  for (const key of DESIGN_KEYS.filter((k) => k in figma)) {
    const [f, a] = [figma[key], app[key]];
    let same;
    let shown = [f, a];
    if (key === 'fill' || key === 'color') same = sameColor(f, a);
    else if (key === 'stroke') {
      same = !f ? !a : !!a && near(f.width ?? 1, a.width) && sameColor(f.color, a.color);
      shown = [strokeText(f), strokeText(a)];
    } else if (key === 'radius' || key === 'padding') same = four(f).every((v, i) => near(v, a[i]));
    else if (key === 'fontFamily') {
      // the first family the app asks for, against Figma's name: "BrandSansWeb Regular" is Figma's "Brand Sans"
      const bare = (v) => String(v).split(',')[0].toLowerCase().replace(/[^a-z0-9]/g, '').replace(/(web|regular|webfont)/g, '');
      same = bare(a) === bare(f);
    }
    else if (key === 'lineHeight') same = a === 'normal' || f === 'normal' ? a === f : near(f, a);
    else same = near(f, a, key === 'fontWeight' ? 0 : 0.5);
    if (!same) out.push({ key, figma: shown[0], app: shown[1] });
  }
  return out;
}

export async function designCheck(page, { dir, name }, locator, figma, { text, deliberate = {} } = {}) {
  const folder = join(dirname(dir), 'design');
  mkdirSync(folder, { recursive: true });
  const record = (rest) => {
    const row = { name, node: figma.node ?? null, file: figma.file ?? null, frame: figma.frame ?? null, run: basename(dir), ...rest };
    writeFileSync(join(folder, `${name}.json`), JSON.stringify(row, null, 2));
    return row;
  };
  if (figma.missing || !figma.node) {
    console.log(`    ⚠ design ${name}: no Figma node (${figma.missing ?? 'none given'}); not compared`);
    return record({ status: 'no-node', why: figma.missing ?? 'no node given' });
  }
  await locator.scrollIntoViewIfNeeded();
  const appFile = join(folder, `${name}-app.png`);
  await locator.screenshot({ path: appFile });
  const app = await appStyles(locator, text);
  const all = designDiff(figma, app);
  const mismatches = all.filter((m) => !deliberate[m.key]);
  const kept = all.filter((m) => deliberate[m.key]).map((m) => ({ ...m, reason: deliberate[m.key] }));
  const side = join(folder, `${name}-side.png`);
  const width = Math.round((await locator.boundingBox())?.width ?? 400);
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const img = (f) => (f && existsSync(f) ? `<img src="data:image/png;base64,${readFileSync(f).toString('base64')}" style="width:${width}px">` : '<p style="color:#b00">no Figma picture</p>');
  const rows = all.map((m) => `<tr><td>${m.key}</td><td>${esc(JSON.stringify(m.figma))}</td><td>${esc(JSON.stringify(m.app))}</td><td>${deliberate[m.key] ? `kept: ${esc(deliberate[m.key])}` : '✗'}</td></tr>`).join('');
  const sheet = await page.context().newPage();
  try {
    await sheet.setContent(`<!doctype html><body style="margin:16px;font:13px sans-serif;background:#fff">
<div style="display:flex;flex-direction:column;gap:16px;align-items:flex-start"><figure style="margin:0"><figcaption><b>Figma</b> ${esc(figma.node)}${figma.frame ? ` · ${esc(figma.frame)}` : ''}</figcaption>${img(figma.picture)}</figure>
<figure style="margin:0"><figcaption><b>App</b> ${esc(name)}</figcaption>${img(appFile)}</figure></div>
<table style="margin-top:12px;border-collapse:collapse" border="1" cellpadding="4"><tr><th>property</th><th>Figma</th><th>App</th><th></th></tr>${rows || '<tr><td colspan="4">no differences</td></tr>'}</table></body>`);
    await sheet.screenshot({ path: side, fullPage: true });
  } finally {
    await sheet.close();
  }
  const row = record({ status: mismatches.length ? 'mismatch' : 'match', figma, app, mismatches, deliberate: kept, pictures: { figma: figma.picture ?? null, app: appFile, side } });
  console.log(`    design ${name}: ${mismatches.length ? `${mismatches.length} difference(s) from Figma ${figma.node}` : `matches Figma ${figma.node}`}${kept.length ? `, ${kept.length} kept on purpose` : ''} · ${side}`);
  for (const m of all) console.log(`      ${deliberate[m.key] ? '~' : '✗'} ${m.key}: Figma ${JSON.stringify(m.figma)}, app ${JSON.stringify(m.app)}`);
  if (mismatches.length) throw new Error(`design ${name} differs from Figma ${figma.node}: ${mismatches.map((m) => `${m.key} Figma ${JSON.stringify(m.figma)} vs app ${JSON.stringify(m.app)}`).join('; ')}`);
  return row;
}

const { E2E } = process.env;
const stamp =() => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

// The task folder name kept in $STATE/<taskFile> (routines: card, app: task), or scratch.
export const currentTask = (taskFile) => {
  try {
    return readFileSync(join(STATE, taskFile), 'utf8').trim() || 'scratch';
  } catch {
    return 'scratch';
  }
};

// A new run folder <E2E>/evidence/<task>/<label>-<stamp>, with `last` pointing at it.
export function newEvidenceDir(label, taskFile) {
  const name = `${label}-${stamp()}`;
  const task = currentTask(taskFile);
  const dir = join(E2E, 'evidence', task, name);
  mkdirSync(dir, { recursive: true });
  const last = join(E2E, 'evidence', task, 'last');
  rmSync(last, { force: true });
  symlinkSync(name, last);
  return dir;
}

// What the page sends to the app's API (isApi(url), recorded as apiPath(url)), its console errors and page errors,
// plus rec.quiet (no API call in flight for 0.8 s), rec.settle and rec.problems.
export function recorder(page, { isApi, apiPath }) {
  const rec = { net: [], console: [], errors: [], inflight: new Set(), auth: null };

  page.on('request', (r) => {
    if (!isApi(r.url())) return;
    rec.inflight.add(r);
    const auth = r.headers()['authorization'];
    if (auth) rec.auth = auth;
  });
  page.on('requestfinished', async (r) => {
    if (!isApi(r.url())) return;
    rec.inflight.delete(r);
    const res = await r.response().catch(() => null);
    rec.net.push({ method: r.method(), path: apiPath(r.url()), status: res?.status() ?? 0 });
  });
  page.on('requestfailed', (r) => {
    if (!isApi(r.url())) return;
    rec.inflight.delete(r);
    rec.net.push({ method: r.method(), path: apiPath(r.url()), status: 'failed', error: r.failure()?.errorText });
  });
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') rec.console.push({ type: m.type(), text: m.text().slice(0, 500) });
  });
  page.on('pageerror', (e) => rec.errors.push(String(e).slice(0, 1000)));

  rec.quiet = async (timeout = 20000) => {
    await page.waitForLoadState('load').catch(() => {});
    const deadline = Date.now() + timeout;
    let idleSince = Date.now();
    while (Date.now() < deadline) {
      if (rec.inflight.size > 0) idleSince = Date.now();
      else if (Date.now() - idleSince > 800) return;
      await page.waitForTimeout(100);
    }
  };

  rec.settle = (timeout) => settle(page, rec, timeout);

  const aborted = (n) => n.status === 'failed' && n.method === 'GET' && n.error === 'net::ERR_ABORTED';
  rec.problems = (since = 0, errorsSince = 0) => ({
    failed: rec.net.slice(since).filter((n) => (n.status === 'failed' && !aborted(n)) || n.status >= 500),
    aborted: rec.net.slice(since).filter(aborted),
    rejected: rec.net.slice(since).filter((n) => typeof n.status === 'number' && n.status >= 400 && n.status < 500),
    errors: rec.errors.slice(errorsSince),
  });

  return rec;
}

// Sign-in is the app's own: cli.mjs passes app.signIn(page, rec), which the flow runner calls before the flow.

export function parseRunArgs(rest, flags) {
  const out = { args: [], only: null, set: new Set() };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--only') out.only = rest[++i] ?? '';
    else if (a.startsWith('--only=')) out.only = a.slice(7);
    else if (flags.includes(a)) out.set.add(a);
    else out.args.push(a);
  }
  if (out.only === '') throw new Error('--only needs a regex: --only "R3|Design"');
  return out;
}

// The flow, its local imports (one level: nomination-scenario.mjs and the like) and what the app says the code is:
// the same key means a --before run would show the same thing again.
export function beforeKey(file, { args, only, code }) {
  const h = createHash('sha256');
  const text = readFileSync(file, 'utf8');
  h.update(text);
  for (const m of text.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const dep = resolve(dirname(file), m[1]);
    h.update(`\0${m[1]}\0${existsSync(dep) ? readFileSync(dep) : 'missing'}`);
  }
  h.update(`\0${JSON.stringify({ args, only, code })}`);
  return h.digest('hex').slice(0, 16);
}

// Each shot's hash against the newest earlier run of the same flow and mode (before or not), by shot name, so after
// a re-run only the changed shots need opening.
export function shotChanges(dir, before) {
  const hashes = (d) => {
    const list = readJson(join(d, 'shots.json'), []);
    return Object.fromEntries(list.map((s) => [s.name, existsSync(join(d, s.file)) ? createHash('sha1').update(readFileSync(join(d, s.file))).digest('hex') : null]));
  };
  const now = hashes(dir);
  if (!Object.keys(now).length) return null;
  const prefix = basename(dir).replace(/-\d{8}-\d{6}$/, '-');
  const prev = readdirSync(dirname(dir))
    .filter((n) => n.startsWith(prefix) && n < basename(dir) && /-\d{8}-\d{6}$/.test(n))
    .sort().reverse()
    .find((n) => existsSync(join(dirname(dir), n, 'shots.json')) && !!readJson(join(dirname(dir), n, 'summary.json'), {}).before === !!before);
  if (!prev) return null;
  const old = hashes(join(dirname(dir), prev));
  const names = Object.keys(now);
  return {
    prev,
    changed: names.filter((n) => n in old && old[n] !== now[n]),
    added: names.filter((n) => !(n in old)),
    same: names.filter((n) => n in old && old[n] === now[n]),
  };
}

function printShotChanges(c) {
  if (!c) return;
  const list = (a) => a.join(', ') || 'none';
  console.log(`  shots vs ${c.prev}: changed ${list(c.changed)} · new ${list(c.added)} · identical ${c.same.length}${c.same.length ? ` (${c.same.join(', ')})` : ''}`);
  console.log('  open only the changed and new shots (their focus shot when there is one); identical ones show nothing new');
}

// `<cli> run <flow> [--headed] [--before] [--red] [--force] [--only <regex>] [args…]`: runs a flow's steps in a
// signed-in browser and writes the run folder.
//   --red: every step runs even after a failure, and inside a t.step every wait gives up after 5 s instead of 30 s, the
//     flow's own { timeout } included (a red run's failures are missing features, not slow pages; see capTimeouts).
//     t.setup steps and normal runs keep Playwright's defaults and the flow's timeouts.
//   --only <regex>: runs the t.setup steps and the steps whose name matches (case-insensitive); the rest are skipped.
//   --before: when the app gives beforeKey() and the flow (with its local imports), its args, --only and the code the
//     app serves are the same as the last passing --before run of this flow, that run is reused instead (said so);
//     --force runs it anyway.
// The app supplies:
//   cli, taskFile, frontend, accountFile, testerShot (see shoot), launch({ headed }) -> { context, page, user },
//   recorderOptions ({ isApi, apiPath }), flags (its own extra flags, removed from t.args), check(file) (refuse a flow),
//   tools({ page, rec, user }) -> { as, api, … } (t's app-specific members), summary() (extra summary.json fields) and
//   beforeKey() (what the served code is, for --before reuse; without it every --before run runs).
export const RED_TIMEOUT_MS = 5000;
const PLAYWRIGHT_TIMEOUT_MS = 30000;

// --red: while a check step runs, every Playwright wait gives up after `ms`, also when the flow passes its own
// { timeout: 30000 } (many flows do), by capping the timeout option of the Locator and Page methods.
// Setup steps keep the full timeouts: a slow import or job there is real work, not a missing feature.
const redCap = { ms: 0 };
const LOCATOR_WAITS = ['waitFor', 'click', 'dblclick', 'fill', 'clear', 'check', 'uncheck', 'setChecked', 'hover', 'focus', 'press', 'pressSequentially', 'type', 'selectOption', 'selectText', 'setInputFiles', 'tap', 'dragTo', 'scrollIntoViewIfNeeded', 'textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute', 'boundingBox', 'screenshot', 'ariaSnapshot'];
const PAGE_WAITS = ['goto', 'reload', 'waitForURL', 'waitForSelector', 'waitForResponse', 'waitForRequest', 'waitForLoadState', 'waitForEvent', 'click', 'fill'];
function capTimeouts(page) {
  const cap = (a) => (redCap.ms && a && typeof a === 'object' && !Array.isArray(a) && 'timeout' in a && !(a.timeout > 0 && a.timeout <= redCap.ms) ? { ...a, timeout: redCap.ms } : a);
  for (const [proto, names] of [[Object.getPrototypeOf(page.locator('body')), LOCATOR_WAITS], [Object.getPrototypeOf(page), PAGE_WAITS]]) {
    for (const n of names) {
      const f = proto[n];
      if (typeof f !== 'function' || f.redCapped) continue;
      const g = function (...a) { return f.apply(this, a.map(cap)); };
      g.redCapped = true;
      proto[n] = g;
    }
  }
}
const redLimit = (page, on) => {
  redCap.ms = on ? RED_TIMEOUT_MS : 0;
  page.setDefaultTimeout(on ? RED_TIMEOUT_MS : PLAYWRIGHT_TIMEOUT_MS);
  page.setDefaultNavigationTimeout(on ? RED_TIMEOUT_MS : PLAYWRIGHT_TIMEOUT_MS);
};

export async function runFlow(flowFile, rest, app) {
  const flags = ['--headed', '--before', '--red', '--force', ...(app.flags ?? [])];
  if (!flowFile) throw new Error(`usage: ${app.cli} run <flow.mjs> ${flags.map((f) => `[${f}]`).join(' ')} [--only <regex>] [args…]`);
  const file = existsSync(flowFile) ? resolve(flowFile) : join(E2E, 'flows', flowFile.endsWith('.mjs') ? flowFile : `${flowFile}.mjs`);
  if (!existsSync(file)) throw new Error(`flow not found: ${flowFile}`);
  app.check?.(file);
  const { args, only, set } = parseRunArgs(rest, flags);
  const headed = set.has('--headed');
  const red = set.has('--red');
  const before = set.has('--before');
  const onlyRe = only ? new RegExp(only, 'i') : null;

  // a --before run identical to the last passing one: reuse it
  let key = null;
  const cacheFile = join(E2E, 'evidence', currentTask(app.taskFile), 'before-cache.json');
  if (before && !red && app.beforeKey) {
    key = beforeKey(file, { args, only, code: app.beforeKey() });
    const hit = readJson(cacheFile, {})[basename(file)];
    const summary = hit?.key === key && readJson(join(hit.dir ?? '', 'summary.json'), null);
    if (summary?.ok && !set.has('--force')) {
      console.log(`  before: reusing ${hit.dir} (flow, its imports, args, --only and the code served are unchanged since that passing --before run; --force runs it again)`);
      markRun(hit.dir, 'before');
      markRun(hit.dir, 'last');
      for (const s of summary.steps ?? []) console.log(`  ${s.skipped ? '-' : s.ok ? '✓' : '✗'} ${s.name}`);
      printSummary(hit.dir, summary);
      return;
    }
  }

  const flow = (await import(pathToFileURL(file).href)).default;

  const { context, page, user } = await app.launch({ headed });
  const rec = recorder(page, app.recorderOptions);
  const dir = newEvidenceDir(`run-${basename(file, '.mjs')}`, app.taskFile);
  copyFileSync(file, join(dir, 'flow.mjs'));
  if (before) markRun(dir, 'before');
  if (red) markRun(dir, 'red');
  if (onlyRe) console.log(`  --only /${only}/i: t.setup steps and matching steps run, the rest are skipped`);
  const steps = [];
  const blockedFrom = blockedSize();
  let shots = 0;
  let checkpoint = 0;
  let errorCheckpoint = 0;

  // a step inside a setup (openCycle's own steps) is setup too: it always runs and keeps the full timeouts
  let setupDepth = 0;
  const runStep = async (name, fn, asSetup) => {
    const setup = asSetup || setupDepth > 0;
    if (onlyRe && !setup && !onlyRe.test(name)) {
      steps.push({ name, skipped: true });
      console.log(`  - ${name} (skipped: --only)`);
      return;
    }
    const started = Date.now();
    const capped = redCap.ms > 0;
    if (red) redLimit(page, !setup);
    if (setup) setupDepth++;
    try {
      await fn();
      steps.push({ name, ok: true, ms: Date.now() - started, ...(setup ? { setup: true } : {}) });
      console.log(`  ✓ ${name}`);
    } catch (e) {
      steps.push({ name, ok: false, error: String(e.message ?? e), ...(setup ? { setup: true } : {}) });
      console.log(`  ✗ ${name}\n      ${String(e.message ?? e).split('\n').join('\n      ')}`);
      const base = join(dir, `failed-${name.replace(/[^a-z0-9]+/gi, '-')}`);
      await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
      const aria = await page.locator('body').ariaSnapshot().catch(() => null);
      if (aria) {
        writeFileSync(`${base}.aria.yml`, `# url: ${page.url()}\n# roles and accessible names on the page when the step failed; build locators from these\n${aria}\n`);
        console.log(`      page structure: ${base}.aria.yml`);
        const excerpt = ariaExcerpt(aria, e.message ?? e);
        const total = aria.split('\n').length;
        console.log(`      ${excerpt.length < total ? `the ${excerpt.length} of ${total} lines that match the locator` : 'the whole page'} (numbers are its file lines):`);
        for (const [n, l] of excerpt) console.log(`      ${String(n + 2).padStart(4)}| ${l}`);
      }
      // a failed setup leaves nothing for the steps after it to check, even in a red run
      if (!red || setup) throw e;
    } finally {
      if (setup) setupDepth--;
      if (red) redLimit(page, capped);
    }
  };

  const t = {
    page,
    args,
    dir,
    log: (msg) => console.log(`    ${msg}`),
    goto: async (route) => {
      await page.goto(app.frontend + route, { waitUntil: 'domcontentloaded' });
      await rec.quiet();
    },
    quiet: (ms) => rec.quiet(ms),
    // t.shot(name, { tester, focus, viewport, settle, wholePage, label, mark, scenario, expected, same }): see shoot
    shot: (name, options) => shoot(page, rec, { dir, index: ++shots, name, app: app.testerShot }, options),
    // t.design(name, locator, figma, { text, deliberate }): the element against its Figma node; see designCheck
    design: (name, locator, figma, options) => designCheck(page, { dir, name }, locator, figma, options),
    expectNoErrors: ({ ignore = [] } = {}) => {
      const p = rec.problems(checkpoint, errorCheckpoint);
      checkpoint = rec.net.length;
      errorCheckpoint = rec.errors.length;
      const ignored = (f) => ignore.some((prefix) => f.path.startsWith(prefix));
      const bad = [...p.failed.filter((f) => !ignored(f)).map((f) => `${f.status} ${f.method} ${f.path}`), ...p.errors];
      if (bad.length) throw new Error(`errors on page:\n      ${bad.join('\n      ')}`);
    },
    // t.step(name, fn): one checked step. t.setup(name, fn): a step the later ones need (data, user, page), which
    // --only always runs; it fails the run at once, even --red.
    step: (name, fn) => runStep(name, fn, false),
    setup: (name, fn) => runStep(name, fn, true),
    ...app.tools({ page, rec, user }),
  };

  let failed = false;
  try {
    await app.signIn(page, rec);
    if (red) capTimeouts(page);
    await flow(t);
    failed = steps.some((s) => s.ok === false);
  } catch (e) {
    failed = true;
    if (!steps.some((s) => s.ok === false)) console.log(`  ✗ ${String(e.message ?? e)}`);
  } finally {
    const skipped = steps.filter((s) => s.skipped).length;
    const summary = writeRun(dir, rec, { flow: file, args, ...(app.summary?.() ?? {}), before, red, only, steps, ok: !failed });
    if (skipped) console.log(`  ${skipped} step(s) skipped by --only`);
    printSummary(dir, summary);
    printShotChanges(shotChanges(dir, before));
    printBlockedSince(blockedFrom);
    await context.close();
    if (key && !failed) {
      const cache = readJson(cacheFile, {});
      cache[basename(file)] = { key, dir, at: new Date().toISOString() };
      writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
    }
  }
  if (failed) process.exitCode = 1;
}
