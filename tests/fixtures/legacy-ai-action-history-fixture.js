import assert from 'node:assert/strict';
import { createAiActions } from '../../src/ai/actions.js';
import { at, edit } from './legacy-calendar-fixture.js';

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

export { actionId, runId, orphanId, marker, databaseFile, keyFile, forbidden, seed };
