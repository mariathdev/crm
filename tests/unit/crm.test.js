import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openCrm } from '../../src/crm.js';

test('persiste a conversa, isola canais e mantém o handoff ao repetir eventos', () => {
  const folder = mkdtempSync(join(tmpdir(), 'follow-leadz-test-'));
  const file = join(folder, 'test.sqlite');
  const inbound = { channel: 'demo', address: 'maria', name: 'Maria', body: 'Qual o preço?', externalId: 'price' };
  let crm = openCrm(file);
  try {
    const lead = crm.receive(inbound);
    assert.equal(lead.stage, 'qualificacao');
    assert.ok(lead.draft);
    crm.recordOutbound(lead.id, 'reply', lead.draft, true);
    assert.equal(crm.receive(inbound).draft, null);
    assert.equal(crm.messages(lead.id).length, 2);

    crm.move(lead.id, 'proposta');
    crm.receive({ ...inbound, body: 'Quero o preço e falar com um atendente', externalId: 'handoff' });
    crm.receive({ ...inbound, externalId: 'while-human' });
    const other = crm.receive({ ...inbound, channel: 'whatsapp' });
    assert.notEqual(lead.id, other.id);

    crm.close();
    crm = openCrm(file);
    assert.equal(crm.get(lead.id).handoff, 1);
    assert.equal(crm.get(lead.id).draft, null);
    assert.equal(crm.get(lead.id).stage, 'proposta');
    assert.equal(crm.messages(lead.id).length, 4);

    crm.handoff(lead.id, false);
    assert.equal(crm.receive({ ...inbound, externalId: 'after-human' }).stage, 'proposta');
    assert.ok(crm.get(lead.id).draft);
  } finally {
    crm.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('ordena histórico pela data original, une identificadores e preserva as etiquetas na migração', () => {
  const crm = openCrm(':memory:');
  try {
    const address = '5511999999999@s.whatsapp.net';
    const alternate = '12345@lid';
    const lead = crm.receive({ channel: 'whatsapp', address, body: 'Ao vivo', externalId: 'new', createdAt: '2026-11-05T10:00:00.000Z' });
    const duplicate = crm.receive({ channel: 'whatsapp', address: alternate, name: 'Contato', body: 'Ao vivo', externalId: 'new', createdAt: '2026-11-05T10:00:00.000Z' });
    crm.label(lead.id, 'add', 'Prioritário');
    crm.label(lead.id, 'add', 'PRIORITÁRIO');
    crm.label(duplicate.id, 'add', 'Recorrente');
    crm.move(duplicate.id, 'proposta');
    crm.sync(Array.from({ length: 90 }, (_, index) => ({
      channel: 'whatsapp', address, alternate,
      body: 'Orçamento antigo', externalId: 'history-' + index, live: false,
      createdAt: new Date(Date.UTC(2026, 9, 2, 0, index)).toISOString()
    })));
    assert.equal(crm.leads().length, 1);
    assert.equal(crm.leads()[0].last_message, 'Ao vivo');
    assert.equal(crm.get(lead.id).stage, 'proposta');
    assert.equal(crm.get(lead.id).draft, null);
    assert.equal(crm.get(lead.id).address, alternate);
    assert.equal(crm.get(lead.id).name, 'Contato');
    assert.equal(crm.canonicalId(duplicate), lead.id);
    assert.deepEqual(crm.get(lead.id).labels, ['Prioritário', 'Recorrente']);
    const latest = crm.page(lead.id);
    assert.equal(latest.messages.length, 80);
    assert.equal(latest.hasMore, true);
    const older = crm.page(lead.id, latest.messages[0].id);
    assert.equal(older.messages.length, 11);
    assert.equal(older.hasMore, false);
    crm.label(lead.id, 'remove', 'prioritário');
    assert.deepEqual(crm.get(lead.id).labels, ['Recorrente']);
  } finally {
    crm.close();
  }
});

test('preserva etapas renomeadas, mensagens salvas e fila em reinícios', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-schedule-'));
  const path = join(dir, 'inbox.sqlite');
  let crm = openCrm(path);
  try {
    const lead = crm.receive({ channel: 'whatsapp', address: '12345@lid', body: 'Olá', externalId: 'inbox-1' });
    const stages = crm.pipeline().reverse().map(([id, name]) => ({ id, name: id === 'novo' ? 'Entrada' : name }));
    crm.savePipeline([{ id: null, name: 'Reunião' }, ...stages]);
    assert.equal(crm.get(lead.id).stage, 'novo');
    assert.equal(crm.pipeline()[0][1], 'Reunião');
    assert.deepEqual(crm.pipeline().at(-1), ['novo', 'Entrada']);
    const quick = crm.addQuickReply('Boas-vindas', '[Áudio] Boas-vindas', Buffer.from('ogg fixture'));
    const due = '2026-11-05T11:00:00.000Z';
    const account = '999@s.whatsapp.net';
    const metadata = { userId: 'agent-1' };
    const pending = crm.addSchedule(lead.id, due, quick.body, quick.audio_id, account, metadata);
    const canceled = crm.addSchedule(lead.id, due, 'Cancelar', null, account, metadata);
    const interrupted = crm.addSchedule(lead.id, due, 'Interrompida', null, account, metadata);
    assert.equal(crm.cancelSchedule(lead.id, canceled.id).changes, 1);
    assert.equal(crm.claimSchedule(interrupted.id).changes, 1);
    assert.equal(crm.cancelSchedule(lead.id, interrupted.id).changes, 0);
    crm.deleteQuickReply(quick.id);
    crm.close();
    crm = openCrm(path);
    crm.recoverSchedules();
    assert.equal(crm.schedules(lead.id).find(item => item.id === interrupted.id).status, 'uncertain');
    assert.equal(crm.nextSchedule(due, 'other-account'), undefined);
    assert.equal(crm.nextSchedule(due, account).id, pending.id);
    assert.equal(crm.claimSchedule(pending.id).changes, 1);
    assert.equal(crm.claimSchedule(pending.id).changes, 0);
    crm.finishSchedule(pending, 'out-1');
    assert.equal(crm.nextSchedule(due, account), undefined);
    assert.equal(crm.messages(lead.id).at(-1).audio_id, quick.audio_id);
    assert.equal(Buffer.from(crm.audio(quick.audio_id)).toString(), 'ogg fixture');
    assert.equal(crm.schedules(lead.id).find(item => item.id === pending.id).status, 'sent');
    assert.equal(crm.pipeline()[0][1], 'Reunião');
  } finally {
    crm.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('roteiro libera o próximo passo após o intervalo e para quando o envio é incerto', () => {
  const crm = openCrm(':memory:');
  try {
    const lead = crm.receive({ channel: 'demo', address: 'roteiro', name: 'Teste' });
    const now = Date.parse('2026-11-06T12:00:00Z');
    const iso = (offset = 0) => new Date(now + offset * 1000).toISOString();
    const steps = [
      { body: 'Primeiro', audio_id: null, delay: 0 },
      { body: 'Segundo', audio_id: null, delay: 5 },
      { body: 'Terceiro', audio_id: null, delay: 0 }
    ];
    crm.startFlow(lead.id, 'demo', steps, iso(), { userId: 'agent-1' });
    const first = crm.nextSchedule(iso(), '');
    assert.equal(first.step_no, 1);
    crm.claimSchedule(first.id);
    assert.equal(crm.nextSchedule(iso(100), ''), undefined);
    crm.finishSchedule(first, 'flow-1', now + 10000);
    assert.equal(crm.nextSchedule(iso(14), ''), undefined);
    const second = crm.nextSchedule(iso(15), '');
    assert.equal(second.step_no, 2);
    crm.claimSchedule(second.id);
    crm.recoverSchedules();
    assert.equal(crm.nextSchedule(iso(120), ''), undefined);
    const remaining = crm.schedules(lead.id);
    assert.equal(remaining.find(row => row.step_no === 2).status, 'uncertain');
    assert.equal(remaining.find(row => row.step_no === 3).status, 'blocked');
    assert.equal(crm.cancelSchedule(lead.id, remaining.find(row => row.step_no === 3).id).changes, 1);
  } finally { crm.close(); }
});

test('etiquetas nativas são independentes das tags locais e da conta', () => {
  const crm = openCrm(':memory:');
  try {
    const account = '123@s.whatsapp.net';
    const address = '5521000000000@s.whatsapp.net';
    const alternate = '987@lid';
    const lead = crm.receive({ channel: 'whatsapp', address, name: 'Lead' });
    crm.label(lead.id, 'add', 'Tag CRM');
    crm.associateNativeLabel(account, { address: alternate, alternate: address, id: '6', active: true });
    crm.editNativeLabel(account, { id: '6', name: 'Em negociação' });
    assert.deepEqual(crm.nativeForLead(account, lead.id).map(item => item.name), ['Em negociação']);
    assert.equal(crm.leads().length, 1);
    assert.deepEqual(crm.nativeForLead('outra-conta', lead.id), []);
    crm.associateNativeLabel(account, { address, id: '6', active: false });
    assert.deepEqual(crm.nativeForLead(account, lead.id), []);
    assert.deepEqual(crm.get(lead.id).labels, ['Tag CRM']);
  } finally { crm.close(); }
});

test('boas-vindas, decisão e saída funcionam apenas sobre mensagens novas e únicas', () => {
  const crm = openCrm(':memory:');
  try {
    const account = '123@s.whatsapp.net';
    const address = '987@lid';
    const base = { channel: 'whatsapp', address, account, direction: 'in' };
    crm.saveAutoConfig(account, { welcome: 'Olá', welcomeEnabled: true, graphEnabled: true, graph: {
      trigger: 'first', start: 'a', nodes: [
        { id: 'a', body: 'Digite 1', audio_id: null, options: [{ word: '1', next: 'b' }] },
        { id: 'b', body: 'Escolheu 1', audio_id: null, options: [], next: null }
      ]
    } });
    const first = { ...base, externalId: 'in-1', body: 'Oi' };
    const lead = crm.receive(first);
    crm.receive(first);
    assert.equal(crm.schedules(lead.id).length, 2);
    const finish = expected => {
      const job = crm.nextSchedule(new Date(Date.now() + 100).toISOString(), account);
      assert.equal(job.body, expected);
      crm.claimSchedule(job.id);
      crm.finishSchedule(job, 'out-' + job.id);
    };
    finish('Olá');
    finish('Digite 1');
    crm.receive({ ...base, externalId: 'in-2', body: ' 1 ' });
    finish('Escolheu 1');
    crm.receive({ ...base, externalId: 'in-3', body: 'SAIR' });
    assert.equal(crm.optedOut(lead.id), true);
    assert.equal(crm.schedules(lead.id).length, 3);
    const historic = crm.receive({ ...base, address: '654@lid', externalId: 'old', body: 'Oi', live: false });
    assert.deepEqual(crm.schedules(historic.id), []);
  } finally { crm.close(); }
});

test('disparo respeita intervalo confirmado, conta e término da janela', () => {
  const crm = openCrm(':memory:');
  try {
    const account = '123@s.whatsapp.net';
    const ids = ['12@lid', '13@lid'].map(address => crm.receive({ channel: 'whatsapp', address }).id);
    const now = Date.parse('2026-11-06T12:00:00Z');
    const iso = seconds => new Date(now + seconds * 1000).toISOString();
    crm.startCampaign(account, 'Campanha', ids, [{ body: 'Oi', audio_id: null, delay: 0 }], 10, 25, now);
    assert.equal(crm.nextSchedule(iso(0), 'outra'), undefined);
    const job = crm.nextSchedule(iso(0), account);
    crm.claimSchedule(job.id);
    crm.finishSchedule(job, 'sent-1', now + 8000);
    assert.equal(crm.nextSchedule(iso(17), account), undefined);
    assert.equal(crm.nextSchedule(iso(18), account).lead_id, ids[1]);
    assert.equal(crm.nextSchedule(iso(26), account), undefined);
    assert.equal(crm.campaigns(account)[0].remaining, 0);
  } finally { crm.close(); }
});

test('menu segue a saída pelo número ou pelo ID da lista vigente', () => {
  const crm = openCrm(':memory:');
  try {
    const account = '123@s.whatsapp.net';
    const next = () => crm.nextSchedule(new Date(Date.now() + 100).toISOString(), account);
    for (const [index, format] of ['numbered', 'list'].entries()) {
      crm.saveAutoConfig(account, { graphEnabled: true, graph: {
        trigger: 'first', start: 'a', nodes: [
          { id: 'a', format, body: 'Quer o catálogo?', audio_id: null,
            options: [{ word: 'sim', label: 'Sim', next: 'b' }, { word: 'não', label: 'Não', next: null }] },
          { id: 'b', body: 'Aqui está', audio_id: null, options: [], next: null }
        ]
      } });
      const base = { channel: 'whatsapp', address: (900 + index) + '@lid', account, direction: 'in' };
      crm.receive({ ...base, externalId: 'start', body: 'Oi' });
      const job = next();
      assert.match(job.body, /1\. Sim\n2\. Não/);
      const menu = crm.listForJob(job);
      assert.equal(Boolean(menu), format === 'list');
      crm.claimSchedule(job.id);
      crm.finishSchedule(job, 'out');
      crm.receive({ ...base, externalId: 'stale', body: 'Sim', listRowId: 'inbox:0:1' });
      assert.equal(next(), undefined);
      crm.receive({ ...base, externalId: 'answer', body: menu ? 'Sim' : '1', listRowId: menu?.rows[0].rowId });
      const reply = next();
      assert.equal(reply.body, 'Aqui está');
      crm.claimSchedule(reply.id);
      crm.finishSchedule(reply, 'reply');
    }
  } finally { crm.close(); }
});
