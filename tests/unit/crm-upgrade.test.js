import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCrm } from '../../src/crm.js';

const account = '5511000000001@s.whatsapp.net';
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const event = (address, externalId, body = 'Olá', extra = {}) => ({ channel: 'whatsapp', address, name: 'Contato de teste', externalId, body, account, ...extra });
const legacy = {
  welcome: 'Boas-vindas legadas', welcomeEnabled: true, graphEnabled: true,
  graph: { trigger: 'first', start: 'legacy-question', nodes: [
    { id: 'legacy-question', title: 'Pergunta', body: 'Pergunta legada', audio_id: null, options: [{ word: 'sim', next: 'legacy-end' }] },
    { id: 'legacy-end', title: 'Fim', body: 'Resposta legada', audio_id: null, options: [], next: null }
  ] }
};

test('hook externo recebe somente novas entradas ao vivo, uma vez, com first e canal corretos', async () => {
  const events = [];
  const crm = openCrm(':memory:', { externalAutomations: true, onInbound: value => events.push(value) });
  try {
    const first = event('5511000000020@s.whatsapp.net', 'live-1');
    const lead = crm.receive(first);
    crm.receive(first);
    crm.receive({ ...first, externalId: 'out-1', direction: 'out', body: 'Resposta manual' });
    crm.receive({ ...first, externalId: 'history-1', body: 'Mensagem importada', live: false });
    crm.receive({ ...first, externalId: 'suppressed-1', body: 'Integração já tratada', suppressAutomation: true });
    crm.receive({ ...first, externalId: 'live-2', body: 'Nova entrada' });
    const demo = crm.receive(event('contato-demo', 'demo-1', 'Teste', { channel: 'demo', account: undefined }));
    await nextTurn();
    assert.deepEqual(events.map(item => [item.leadId, item.eventId, item.first, item.account, item.channel]), [
      [lead.id, 'live-1', true, account, 'whatsapp'],
      [lead.id, 'live-2', false, account, 'whatsapp'],
      [demo.id, 'demo-1', true, 'demo', 'demo']
    ]);
    assert.equal(crm.messages(lead.id).length, 5);
    assert.equal(crm.schedules(lead.id).length, 0);
  } finally { crm.close(); }
});

test('histórico importado antes da primeira entrada ao vivo não dispara boas-vindas retrospectivas', async () => {
  const events = [];
  const crm = openCrm(':memory:', { externalAutomations: true, onInbound: value => events.push(value) });
  try {
    const base = event('5511000000021@s.whatsapp.net', 'old-import', 'Conversa antiga', { live: false });
    crm.sync([base, { ...base, externalId: 'old-import-2' }]);
    const lead = crm.receive({ ...base, externalId: 'now-live', body: 'Voltei', live: true });
    await nextTurn();
    assert.equal(events.length, 1);
    assert.equal(events[0].leadId, lead.id);
    assert.equal(events[0].first, false);
    assert.equal(events[0].eventId, 'now-live');
  } finally { crm.close(); }
});

test('externalAutomations ignora filas legadas novas e mantém atendimento humano e opt-out', async () => {
  const events = [];
  const crm = openCrm(':memory:', { externalAutomations: true, onInbound: value => events.push(value) });
  try {
    crm.saveAutoConfig(account, legacy);
    const lead = crm.receive(event('5511000000022@s.whatsapp.net', 'first'));
    assert.equal(crm.schedules(lead.id).length, 0);
    crm.receive(event(lead.address, 'human', 'Quero falar com um atendente'));
    assert.equal(crm.get(lead.id).handoff, 1);
    crm.receive(event(lead.address, 'while-human', 'Quero o preço'));
    assert.equal(crm.get(lead.id).handoff, 1);
    assert.equal(crm.get(lead.id).draft, null);
    crm.handoff(lead.id, false);
    const now = Date.now();
    crm.startCampaign(account, 'Campanha de teste', [lead.id], [{ body: 'Campanha pendente', audio_id: null, delay: 0 }], 60, 3600, now);
    crm.receive(event(lead.address, 'opt-out', 'STOP'));
    assert.equal(crm.optedOut(lead.id), true);
    assert.equal(crm.schedules(lead.id).find(item => item.body === 'Campanha pendente').status, 'cancelled');
    await nextTurn();
    assert.deepEqual(events.map(item => item.eventId), ['first', 'human', 'while-human', 'opt-out']);
    assert.deepEqual(crm.autoConfig(account), legacy);
  } finally { crm.close(); }
});

test('hook externo só é publicado depois do commit, nunca para um lote revertido', async () => {
  const events = [];
  const crm = openCrm(':memory:', { externalAutomations: true, onInbound: value => events.push(value) });
  try {
    const base = event('5511000000023@s.whatsapp.net', 'existing');
    const lead = crm.receive(base);
    await nextTurn();
    events.length = 0;
    assert.throws(() => crm.sync([
      { ...base, externalId: 'rolled-back', body: 'Esta mensagem será revertida' },
      event('5511000000024@s.whatsapp.net', 'invalid', null)
    ]));
    await nextTurn();
    assert.equal(crm.messages(lead.id).length, 1);
    assert.equal(crm.leads().length, 1);
    assert.equal(events.length, 0, 'Nenhuma automação pode receber mensagens de uma transação revertida');
  } finally { crm.close(); }
});

test('cutover aposenta estados automáticos antigos uma vez e preserva dados e envios manuais', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'leadz-crm-upgrade-'));
  const filename = join(directory, 'inbox.sqlite');
  let crm = openCrm(filename);
  try {
    crm.saveAutoConfig(account, legacy);
    const automated = crm.receive(event('5511000000025@s.whatsapp.net', 'legacy-incoming'));
    const oldJobs = crm.schedules(automated.id);
    assert.equal(oldJobs.length, 2);
    const sending = oldJobs.find(item => item.body === legacy.welcome);
    crm.claimSchedule(sending.id);
    const aiAccount = '5511000000010@s.whatsapp.net';
    crm.saveAutoConfig(aiAccount, { ai: { enabled: true, provider: 'openai', model: 'gpt-4.1-mini', instructions: 'Instruções anteriores', attachmentIds: [] } });
    const aiLead = crm.receive(event('5511000000026@s.whatsapp.net', 'legacy-ai', 'Pergunta anterior', { account: aiAccount }));
    assert.equal(crm.schedules(aiLead.id).length, 1);
    const manual = crm.receive(event('5511000000027@s.whatsapp.net', 'manual-history', 'Histórico existente', { live: false }));
    crm.move(manual.id, 'proposta');
    crm.label(manual.id, 'add', 'Cliente existente');
    const quick = crm.addQuickReply('Modelo existente', 'Mensagem pronta');
    const manualJob = crm.addSchedule(manual.id, new Date(Date.now() + 600000).toISOString(), 'Envio manual', null, account);
    crm.startCampaign(account, 'Campanha existente', [manual.id], [{ body: 'Envio de campanha', audio_id: null, delay: 0 }], 60, 3600, Date.now());
    crm.startFlow(manual.id, account, [
      { body: 'Roteiro manual 1', audio_id: null, delay: 0 },
      { body: 'Roteiro manual 2', audio_id: null, delay: 60 }
    ], new Date(Date.now() + 600000).toISOString());
    const priorConfig = crm.configs();
    const priorMessages = crm.messages(manual.id);
    crm.close();
    crm = openCrm(filename, { externalAutomations: true });
    assert.equal(typeof crm.retireLegacyAutomation, 'function');
    crm.retireLegacyAutomation();
    const remaining = crm.schedules(automated.id);
    assert.equal(remaining.find(item => item.id === sending.id).status, 'uncertain');
    assert.equal(remaining.find(item => item.body === 'Pergunta legada').status, 'cancelled');
    assert.equal(crm.schedules(aiLead.id)[0].status, 'cancelled');
    const manualJobs = crm.schedules(manual.id);
    assert.equal(manualJobs.find(item => item.id === manualJob.id).status, 'pending');
    assert.equal(manualJobs.find(item => item.body === 'Envio de campanha').status, 'pending');
    assert.equal(manualJobs.find(item => item.body === 'Roteiro manual 1').status, 'pending');
    assert.equal(manualJobs.find(item => item.body === 'Roteiro manual 2').status, 'waiting');
    assert.deepEqual(crm.configs(), priorConfig);
    assert.deepEqual(crm.messages(manual.id), priorMessages);
    assert.equal(crm.get(manual.id).stage, 'proposta');
    assert.deepEqual(crm.get(manual.id).labels, ['Cliente existente']);
    assert.equal(crm.quickReply(quick.id).body, 'Mensagem pronta');
    const inspection = new DatabaseSync(filename, { readOnly: true });
    assert.equal(inspection.prepare('SELECT COUNT(*) AS n FROM auto_sessions').get().n, 0);
    inspection.close();
    const snapshot = crm.schedules(manual.id);
    crm.retireLegacyAutomation();
    crm.close();
    crm = openCrm(filename, { externalAutomations: true });
    crm.retireLegacyAutomation();
    assert.deepEqual(crm.schedules(manual.id), snapshot);
    assert.deepEqual(crm.configs(), priorConfig);
    assert.equal(crm.leads().length, 3);
  } finally { crm.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('migra agendamentos sem responsável preservando conteúdo e campanhas', () => {
  const directory = mkdtempSync(join(tmpdir(), 'leadz-schedule-upgrade-'));
  const filename = join(directory, 'inbox.sqlite');
  const now = Date.parse('2026-11-28T10:00:00.000Z');
  const due = new Date(now).toISOString();
  let crm = openCrm(filename);
  try {
    const lead = crm.receive(event('5511000000028@s.whatsapp.net', 'legacy-scheduled'));
    const quick = crm.addQuickReply('Arquivo de teste', 'Áudio para revisão', Buffer.from('audio fixture'));
    const single = crm.addSchedule(lead.id, due, quick.body, quick.audio_id, account);
    const interrupted = crm.addSchedule(lead.id, due, 'Envio anterior em andamento', null, account);
    crm.claimSchedule(interrupted.id);
    const steps = ['Primeiro passo legado', 'Segundo passo legado'].map(body => ({ body, audio_id: null, delay: 60 }));
    const runId = crm.startFlow(lead.id, account, steps, due);
    crm.startCampaign(account, 'Campanha existente', [lead.id], [{ body: 'Campanha em andamento', audio_id: null, delay: 0 }], 60, 3600, now);
    crm.close();
    crm = null;
    const beforeUpgrade = new DatabaseSync(filename);
    try { beforeUpgrade.exec('ALTER TABLE scheduled_messages DROP COLUMN sender_user_id; ALTER TABLE scheduled_messages DROP COLUMN blocked_reason;'); }
    finally { beforeUpgrade.close(); }

    crm = openCrm(filename, { externalAutomations: true });
    crm.recoverSchedules();
    const jobs = crm.schedules(lead.id);
    const blocked = jobs.find(job => job.id === single.id);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blocked_reason, 'actor_missing');
    assert.equal(blocked.body, quick.body);
    assert.deepEqual(blocked.attachment, single.attachment);
    assert.equal(Buffer.from(crm.audio(quick.audio_id)).toString(), 'audio fixture');
    assert.equal(jobs.find(job => job.id === interrupted.id).status, 'uncertain');
    assert.deepEqual(jobs.filter(job => job.run_id === runId).sort((a, b) => a.step_no - b.step_no).map(job => [job.body, job.status, job.blocked_reason]),
      steps.map(step => [step.body, 'blocked', 'actor_missing']));
    const campaign = crm.nextSchedule(due, account);
    assert.equal(campaign.body, 'Campanha em andamento');
    assert.equal(campaign.is_manual, 0);
    assert.equal(crm.cancelSchedule(lead.id, blocked.id).changes, 1);
    assert.equal(crm.cancelSchedule(lead.id, jobs.find(job => job.run_id === runId).id).changes, 2);
    const reviewed = crm.schedules(lead.id);
    crm.close();
    crm = null;
    crm = openCrm(filename, { externalAutomations: true });
    crm.recoverSchedules();
    assert.deepEqual(crm.schedules(lead.id), reviewed);
  } finally { crm?.close(); rmSync(directory, { recursive: true, force: true }); }
});
