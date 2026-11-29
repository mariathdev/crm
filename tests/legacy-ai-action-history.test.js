import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createAiActions } from '../ai-actions.js';
import { prepareLegacyAiActionHistorySource, reconcileLegacyAiActionHistory } from '../storage/legacy-ai-action-history.js';
import { inventoryLegacyCopy } from '../storage/legacy-inventory.js';
import { at, edit } from './legacy-calendar-fixture.js';
import { legacyWorkflowFixture } from './legacy-workflow-fixture.js';

const actionId = '11111111-1111-4111-8111-111111111111';
const runId = '00000000-0000-4000-8000-000000000001';
const orphanId = '22222222-2222-4222-8222-222222222222';
const marker = 'MIG71_CONTEUDO_PRIVADO';
const databaseFile = 'ai-actions.sqlite';
const keyFile = 'action-vault.key';
const forbidden = () => assert.fail('O ensaio tentou executar um efeito externo.');

async function seed(directory, workspaceId, { peer = false } = {}) {
  let clock = Date.parse(at(1)), calls = 0;
  const actions = createAiActions({ directory, workspaceId, now: () => clock, nativeExecutor: forbidden,
    async transport() {
      calls += 1;
      if (calls === 2) throw new Error(marker);
      return { ok: true, status: 200, data: { success: true, bookingId: marker + '-' + workspaceId } };
    } });
  try {
    const create = (name, requireConfirmation) => actions.create({ name, title: marker, url: 'https://calendar.example.com/action',
      method: 'POST', effect: 'write', referencePath: 'bookingId', requireConfirmation,
      fields: [{ name: 'title', type: 'string', required: true }] });
    const normal = create('book_mig71', false);
    edit(directory, databaseFile, db => db.prepare('UPDATE ai_actions SET id=? WHERE id=?').run(actionId, normal.id));
    const invoke = (name, turnId, title) => actions.execute({ name, arguments: { title }, context: { leadId: 1, account: 'demo', turnId } });
    clock = Date.parse(at(2));
    assert.equal((await invoke(normal.name, 'synthetic-success', marker)).status, 'succeeded');
    edit(directory, databaseFile, db => db.prepare('UPDATE ai_action_runs SET id=? WHERE action_id=?').run(runId, actionId));
    if (!peer) {
      clock = Date.parse(at(3));
      assert.equal((await invoke(normal.name, 'synthetic-uncertain', marker + '-outro')).status, 'uncertain');
      edit(directory, databaseFile, db => db.prepare("UPDATE ai_action_runs SET status='processing',action_id=? WHERE status='uncertain'").run(orphanId));
      clock = Date.parse(at(4));
      actions.update(actionId, { url: 'https://calendar.example.com/updated' });
      const confirm = create('confirm_mig71', true);
      clock = Date.parse(at(5));
      assert.equal((await invoke(confirm.name, marker + '-turno', marker + '-expirado')).status, 'confirmation_required');
      clock = Date.parse(at(6));
      assert.equal((await invoke(confirm.name, 'synthetic-pending', marker + '-pendente')).status, 'confirmation_required');
    }
    assert.equal(calls, peer ? 1 : 2);
  } finally { actions.close(); }
}

test('concilia a custódia e separa a evidência da revisão da definição', async t => {
  const { directory, peerDirectory, peer, absent } = await legacyWorkflowFixture(t);
  await seed(directory, 'default');
  await seed(peerDirectory, peer, { peer: true });
  const rootKey = readFileSync(join(directory, keyFile));
  const peerKey = readFileSync(join(peerDirectory, keyFile));
  t.after(() => { rootKey.fill(0); peerKey.fill(0); });
  const requests = [];
  const custody = { getLegacyAiActionKey(selection) {
    requests.push(selection);
    return selection.workspaceId === 'default' ? rootKey : peerKey;
  } };
  const fetcher = t.mock.method(globalThis, 'fetch', forbidden);
  const manifest = await inventoryLegacyCopy(directory);
  const report = workspaceId => reconcileLegacyAiActionHistory(directory, manifest, { workspaceId, custody, asOf: Date.parse(at(6, 10)) });
  const root = await report('default');
  const other = await report(peer);
  assert.deepEqual(root.counts, { run: 4, confirmation: 2 });
  assert.deepEqual(other.counts, { run: 1, confirmation: 0 });
  assert.deepEqual(root.runs.find(({ state }) => state === 'succeeded'), { ordinal: 1, state: 'succeeded',
    disposition: 'closed_unverified', codes: [], definition: 'definition_updated_after_run', workspaceEnvelopeAuthenticated: true });
  assert.deepEqual(other.runs.find(({ state }) => state === 'succeeded'), { ordinal: 1, state: 'succeeded',
    disposition: 'closed_unverified', codes: [], definition: 'definition_revision_unrecorded', workspaceEnvelopeAuthenticated: true });
  assert.equal(root.runs.find(({ state }) => state === 'processing').definition, 'definition_missing');
  assert.equal(root.runs.find(({ state }) => state === 'processing').disposition, 'effect_uncertain');
  assert.deepEqual(root.confirmations.map(({ expiry }) => expiry).sort(), ['expired', 'pending_review']);
  assert.ok(root.confirmations.every(row => row.disposition === 'requires_review' && row.workspaceEnvelopeAuthenticated));
  assert.equal((await report(absent)).status, 'absent');
  assert.deepEqual(requests, [{ workspaceId: 'default', sourceManifestSha256: root.sourceManifestSha256 },
    { workspaceId: peer, sourceManifestSha256: root.sourceManifestSha256 }]);

  const source = await prepareLegacyAiActionHistorySource(directory, manifest, 'default', custody);
  let released, runBytes, confirmBytes;
  await source.withRecords(async scan => {
    released = scan;
    await scan('run', ({ ordinal, bytes }) => {
      if (ordinal !== 1) return;
      runBytes = bytes;
      const opened = JSON.parse(bytes);
      assert.equal(opened.id, runId);
      assert.equal(opened.actionId, actionId);
      assert.equal(opened.result.reference, marker + '-default');
      assert.match(opened.turnKey, /^[a-f0-9]{64}$/);
    });
    await scan('confirmation', ({ bytes }) => {
      confirmBytes = bytes;
      assert.ok(JSON.parse(bytes).arguments.title.startsWith(marker));
    });
  });
  await assert.rejects(released('run', forbidden), { code: 'LEGACY_AI_ACTION_HISTORY_INVALID' });
  await assert.rejects(source.withRecords(() => { throw new Error(marker); }),
    { code: 'LEGACY_AI_ACTION_HISTORY_INVALID', message: 'O histórico das ações diverge da cópia aceita.' });
  assert.ok(runBytes.every(byte => byte === 0) && confirmBytes.every(byte => byte === 0));
  assert.ok(root.actionsPaused && root.workersPaused && root.effectsPaused);
  for (const value of [marker, runId, actionId, orphanId, directory, 'https://calendar.example.com']) {
    assert.ok(!JSON.stringify({ root, other }).includes(value));
  }
  assert.equal(fetcher.mock.callCount(), 0);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});

test('rejeita troca de empresa, coordenada incoerente e alteração da cópia aceita', async t => {
  const { directory, peerDirectory, peer } = await legacyWorkflowFixture(t);
  await seed(directory, 'default');
  await seed(peerDirectory, peer, { peer: true });
  const accepted = await inventoryLegacyCopy(directory);
  const other = edit(peerDirectory, databaseFile, db => db.prepare('SELECT encrypted FROM ai_action_runs WHERE id=?').get(runId));
  edit(directory, databaseFile, db => {
    db.prepare('UPDATE ai_action_runs SET encrypted=? WHERE id=?').run(other.encrypted, runId);
    db.prepare("UPDATE ai_action_runs SET turn_key='invalido' WHERE status='processing'").run();
    const { fingerprint } = db.prepare('SELECT fingerprint FROM ai_action_confirmations ORDER BY expires_at LIMIT 1').get();
    db.prepare("DELETE FROM ai_action_runs WHERE fingerprint=? AND status='confirmation_required'").run(fingerprint);
  });
  const key = readFileSync(join(directory, keyFile));
  t.after(() => key.fill(0));
  const custody = { getLegacyAiActionKey: () => key };
  await assert.rejects(reconcileLegacyAiActionHistory(directory, accepted, { workspaceId: 'default', custody }),
    { code: 'LEGACY_INVENTORY_MISMATCH' });
  const manifest = await inventoryLegacyCopy(directory);
  const report = await reconcileLegacyAiActionHistory(directory, manifest, { workspaceId: 'default', custody });
  const closed = report.runs.find(({ state }) => state === 'succeeded');
  assert.deepEqual(closed.codes, ['action_authentication_failed']);
  assert.equal(closed.workspaceEnvelopeAuthenticated, false);
  assert.deepEqual(report.runs.find(({ state }) => state === 'processing').codes, ['run_deduplication_unverified']);
  assert.equal(report.confirmations.find(({ history }) => history === 'confirmation_history_missing').workspaceEnvelopeAuthenticated, true);
  const withoutCustody = await reconcileLegacyAiActionHistory(directory, manifest, { workspaceId: 'default' });
  assert.ok(withoutCustody.confirmations.every(row => !row.workspaceEnvelopeAuthenticated && row.codes.includes('action_key_unavailable')));
  await assert.rejects(reconcileLegacyAiActionHistory(directory, manifest, { workspaceId: 'default', asOf: Infinity }),
    { code: 'LEGACY_AI_ACTION_HISTORY_INVALID' });
  await assert.rejects(reconcileLegacyAiActionHistory(directory, manifest, { get workspaceId() { throw new Error(marker); } }),
    { code: 'LEGACY_AI_ACTION_HISTORY_INVALID', message: 'O histórico das ações diverge da cópia aceita.' });
});

test('abre a cópia de ações válida em UTF-16 e classifica suas confirmações', async t => {
  const { directory } = await legacyWorkflowFixture(t);
  edit(directory, databaseFile, db => db.exec("PRAGMA encoding='UTF-16le'"));
  await seed(directory, 'default');
  const key = readFileSync(join(directory, keyFile));
  t.after(() => key.fill(0));
  const report = await reconcileLegacyAiActionHistory(directory, await inventoryLegacyCopy(directory),
    { workspaceId: 'default', custody: { getLegacyAiActionKey: () => key } });
  assert.ok(report.runs.every(({ workspaceEnvelopeAuthenticated }) => workspaceEnvelopeAuthenticated));
  assert.ok(report.confirmations.every(row => row.history === 'confirmation_history_candidate' && row.workspaceEnvelopeAuthenticated));
});

test('sinaliza um fingerprint de operação atribuído a definições diferentes', async t => {
  const { directory } = await legacyWorkflowFixture(t);
  await seed(directory, 'default');
  edit(directory, databaseFile, db => {
    const { fingerprint } = db.prepare('SELECT fingerprint FROM ai_action_runs WHERE id=?').get(runId);
    const { turn_scope: turnScope } = db.prepare("SELECT turn_scope FROM ai_action_runs WHERE status='processing'").get();
    const turnKey = createHash('sha256').update(fingerprint + ':' + turnScope).digest('hex');
    db.prepare("UPDATE ai_action_runs SET fingerprint=?,turn_key=? WHERE status='processing'").run(fingerprint, turnKey);
  });
  const report = await reconcileLegacyAiActionHistory(directory, await inventoryLegacyCopy(directory), { workspaceId: 'default' });
  const records = report.runs.filter(({ state }) => ['processing', 'succeeded'].includes(state));
  assert.deepEqual(records.map(({ codes }) => codes), [['run_fingerprint_ambiguous'], ['run_fingerprint_ambiguous']]);
});

test('mantém cópias do mesmo envelope no cofre fora do conjunto recuperável', async t => {
  const { directory } = await legacyWorkflowFixture(t);
  await seed(directory, 'default');
  edit(directory, databaseFile, db => db.prepare(`UPDATE ai_action_confirmations
    SET encrypted=(SELECT encrypted FROM ai_action_runs WHERE id=?)`).run(runId));
  let openings = 0;
  const key = readFileSync(join(directory, keyFile));
  t.after(() => key.fill(0));
  const custody = { getLegacyAiActionKey() { openings += 1; return key; } };
  const report = await reconcileLegacyAiActionHistory(directory, await inventoryLegacyCopy(directory), { workspaceId: 'default', custody });
  const records = [report.runs.find(({ state }) => state === 'succeeded'), ...report.confirmations];
  assert.ok(records.every(row => row.codes.includes('action_nonce_ambiguous') && !row.workspaceEnvelopeAuthenticated));
  assert.equal(openings, 1);
});
