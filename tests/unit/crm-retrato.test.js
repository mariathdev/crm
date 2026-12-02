// Teste de caracterização do módulo src/crm.js.
// Percorre toda a API pública com dados sintéticos, relógio congelado e identificadores mascarados,
// e compara o resultado (inclusive o conteúdo final de todas as tabelas) com um retrato gravado
// a partir do código original. Para regravar de propósito: CRM_RETRATO_GRAVAR=1 node --test tests/unit/crm-retrato.test.js
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openCrm } from '../../src/crm.js';

const FIXTURE = new URL('../fixtures/crm-retrato.json', import.meta.url);
const realYear = new Date().getUTCFullYear();
const T0 = Date.UTC(2030, 0, 1);
const iso = seconds => new Date(T0 + seconds * 1000).toISOString();

function mask(text) {
  const seen = new Map();
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => {
      if (!seen.has(id)) seen.set(id, `<uuid-${seen.size + 1}>`);
      return seen.get(id);
    })
    .replace(new RegExp(`${realYear}-\\d\\d-\\d\\d[T ]\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z?`, 'g'), '<relogio-real>');
}

const plain = (key, value) => {
  if (ArrayBuffer.isView(value)) return { bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex') };
  if (typeof value === 'bigint') return Number(value);
  return value;
};

function dumpTables(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  const dump = {};
  for (const table of tables) {
    let rows;
    try { rows = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all(); }
    catch { rows = db.prepare(`SELECT * FROM "${table}"`).all(); }
    dump[table] = rows;
  }
  db.close();
  return dump;
}

async function script() {
  const log = [];
  const notes = [];
  const rec = (label, action) => {
    let value;
    try { value = action(); }
    catch (error) { value = { lancou: { name: error.name, message: error.message, status: error.status, code: error.code } }; }
    log.push([label, value]);
    return value;
  };
  const tick = seconds => mock.timers.tick(seconds * 1000);
  const folder = mkdtempSync(join(tmpdir(), 'crm-retrato-'));
  const file = join(folder, 'retrato.sqlite');
  const crm = openCrm(file, { onInbound: note => notes.push(note) });
  try {
    // --- funis e etapas
    rec('pipeline', () => crm.pipeline());
    rec('listPipelines', () => crm.listPipelines());
    rec('getPipeline.default', () => crm.getPipeline('default'));
    rec('getPipeline.inexistente', () => crm.getPipeline('nope'));
    rec('getPipeline.vazio', () => crm.getPipeline(''));
    rec('defaultPipelineId', () => crm.defaultPipelineId());
    const pb = rec('createPipeline.b', () => crm.createPipeline({ name: 'Vendas B', description: '  teste ', color: '#112233', stages: ['Entrada', { name: 'Perdido', outcome: 'lost' }, { name: 'Ganho B', outcome: 'won' }] }));
    tick(1);
    rec('createPipeline.nome-vazio', () => crm.createPipeline({ name: '' }));
    rec('createPipeline.nulo', () => crm.createPipeline(null));
    rec('createPipeline.cor', () => crm.createPipeline({ name: 'x', color: 'red' }));
    rec('createPipeline.etapas-duplicadas', () => crm.createPipeline({ name: 'x', stages: ['A', 'a'] }));
    rec('createPipeline.padrao-invalido', () => crm.createPipeline({ name: 'x', isDefault: 'sim' }));
    rec('createPipeline.sem-etapas', () => crm.createPipeline({ name: 'x', stages: [] }));
    rec('createPipeline.etapa-de-outro', () => crm.createPipeline({ name: 'x', stages: [{ id: 'novo', name: 'Dup' }] }));
    rec('createPipeline.outcome-invalido', () => crm.createPipeline({ name: 'x', stages: [{ name: 'a', outcome: 'meh' }] }));
    const pc = rec('createPipeline.c', () => crm.createPipeline({ name: 'Terceiro' }));
    tick(1);
    rec('updatePipeline.b', () => crm.updatePipeline(pb.id, { name: 'Vendas B2', color: '#445566' }));
    rec('updatePipeline.padrao+inativo', () => crm.updatePipeline(pb.id, { isDefault: true, active: false }));
    rec('updatePipeline.tirar-padrao', () => crm.updatePipeline('default', { isDefault: false }));
    rec('updatePipeline.nome-numero', () => crm.updatePipeline(pb.id, { name: 123 }));
    rec('updatePipeline.arquiva-c', () => crm.updatePipeline(pc.id, { active: false }));
    rec('updatePipeline.padrao-arquivado', () => crm.updatePipeline(pc.id, { isDefault: true }));
    rec('updatePipeline.reativa-c', () => crm.updatePipeline(pc.id, { active: true }));
    rec('updatePipeline.inexistente', () => crm.updatePipeline('nao-existe', { name: 'x' }));
    rec('archivePipeline.default', () => crm.archivePipeline('default'));
    rec('archivePipeline.c', () => crm.archivePipeline(pc.id));
    rec('listPipelines.todos', () => crm.listPipelines({ includeArchived: true }));
    rec('savePipelineStages.arquivado', () => crm.savePipelineStages([{ name: 'x' }], pc.id));
    const base = crm.pipeline().map(([id, name]) => ({ id, name }));
    rec('savePipelineStages.faltando', () => crm.savePipelineStages(base.slice(1)));
    rec('savePipelineStages.outcome-ruim', () => crm.savePipelineStages(base.map(row => ({ ...row, outcome: 'x' }))));
    rec('savePipelineStages.nome-repetido', () => crm.savePipelineStages([...base, { name: base[0].name }]));
    rec('savePipelineStages.mais-uma', () => crm.savePipelineStages([...base, { name: 'Revisão' }]));
    rec('savePipeline.renomeia', () => crm.savePipeline(crm.pipeline().map(([id, name]) => ({ id, name: id === 'novo' ? 'Novo lead!' : name })), 'default'));
    const stagesB = pb.stages;

    // --- regras de distribuição
    rec('saveRoutingRules.texto', () => crm.saveRoutingRules('x'));
    rec('saveRoutingRules.ids-repetidos', () => crm.saveRoutingRules([{ id: 'a', name: 'a', pipelineId: 'default', conditions: [{ field: 'channel', operator: 'exists' }] }, { id: 'a', name: 'b', pipelineId: 'default', conditions: [{ field: 'channel', operator: 'exists' }] }]));
    rec('saveRoutingRules.campo-ruim', () => crm.saveRoutingRules([{ name: 'a', pipelineId: 'default', conditions: [{ field: 'zzz', operator: 'exists' }] }]));
    rec('saveRoutingRules.valor-vazio', () => crm.saveRoutingRules([{ name: 'a', pipelineId: 'default', conditions: [{ field: 'channel', operator: 'equals', value: '' }] }]));
    rec('saveRoutingRules.funil-inexistente', () => crm.saveRoutingRules([{ name: 'a', pipelineId: 'nope', conditions: [{ field: 'channel', operator: 'exists' }] }]));
    rec('saveRoutingRules.ok', () => crm.saveRoutingRules({ rules: [
      { id: 'r-google', name: 'Google Ads', pipelineId: pb.id, conditions: [{ field: 'utm_source', operator: 'equals', value: 'Google' }] },
      { name: 'E-mail', pipelineId: 'default', enabled: false, conditions: [{ field: 'channel', operator: 'equals', value: 'email' }] },
      { id: 'r-lp', name: 'LP', pipelineId: pb.id, stageId: stagesB[1][0], conditions: [{ field: 'landing_url', operator: 'contains', value: '/promo', caseSensitive: true }, { field: 'gclid', operator: 'exists' }] }
    ] }));
    rec('routingRules', () => crm.routingRules());
    rec('previewRouting.google', () => crm.previewRouting({ utm_source: 'google' }));
    rec('previewRouting.lp', () => crm.previewRouting({ landing_url: 'https://exemplo.test/promo?gclid=1' }));
    rec('previewRouting.vazio', () => crm.previewRouting({}));
    rec('previewRouting.lista', () => crm.previewRouting([]));
    rec('previewRouting.nulo', () => crm.previewRouting(null));

    // --- entrada de contatos
    const maria = rec('receive.demo.preco', () => crm.receive({ channel: 'demo', address: 'maria', name: 'Maria', body: 'Qual o preço?', externalId: 'm1', createdAt: iso(10) }));
    tick(1);
    rec('receive.demo.repetido', () => crm.receive({ channel: 'demo', address: 'maria', name: 'Maria', body: 'Qual o preço?', externalId: 'm1', createdAt: iso(10) }));
    rec('recordOutbound.rascunho', () => crm.recordOutbound(maria.id, 'o1', maria.draft, true, null, null, { createdAt: iso(11), userId: 'u1', userName: 'Ana' }));
    rec('get.maria', () => crm.get(maria.id));
    const joao = rec('receive.demo.humano', () => crm.receive({ channel: 'demo', address: 'joao', body: 'Quero falar com um atendente', externalId: 'j1', createdAt: iso(20) }));
    rec('receive.demo.orcamento-no-novo', () => crm.receive({ channel: 'demo', address: 'bia', body: 'Preciso de orçamento', externalId: 'b1', createdAt: iso(21) }));
    const ana = rec('receive.email.google', () => crm.receive({ channel: 'email', address: 'ana@exemplo.test', name: 'Ana', body: 'Olá', externalId: 'e1', createdAt: iso(22), emailAccountId: 'mail1', traffic: { utm_source: 'google', utm_medium: 'cpc', landing_url: 'https://exemplo.test/?utm_campaign=x', occurredAt: iso(22) } }));
    rec('receive.lista-row', () => crm.receive({ channel: 'demo', address: 'joao', body: 'Preço?', externalId: 'j2', listRowId: 'inbox:1:1', createdAt: iso(23) }));
    rec('receive.fixo-no-funil', () => crm.receive({ channel: 'demo', address: 'fixo', body: 'Oi', externalId: 'f1', createdAt: iso(24), pipelineId: pb.id, stageId: stagesB[1][0] }));
    rec('receive.funil-arquivado', () => crm.receive({ channel: 'demo', address: 'arq', body: 'Oi', externalId: 'ar1', pipelineId: 'default', stageId: 'inexistente' }));
    rec('receive.suprime-automacao', () => crm.receive({ channel: 'demo', address: 'sup', body: 'Oi', externalId: 's1', createdAt: iso(25), suppressAutomation: true }));
    rec('receive.so-existente', () => crm.receive({ channel: 'whatsapp', address: 'ninguem@s.whatsapp.net', body: 'x', existingOnly: true }));
    await Promise.resolve();

    // --- WhatsApp: aliases, escopos, mesclagem
    const wa = rec('receive.wa.a', () => crm.receive({ channel: 'whatsapp', address: '5521@s.whatsapp.net', name: 'Zé', body: 'Ao vivo A', externalId: 'wa1', createdAt: iso(30) }));
    const wb = rec('receive.wa.b-fixo', () => crm.receive({ channel: 'whatsapp', address: '777@lid', body: 'sair', externalId: 'wb1', createdAt: iso(29), account: 'acc1', pipelineId: pb.id }));
    rec('label.b', () => { crm.label(wb.id, 'add', 'Quente'); crm.label(wb.id, 'add', 'QUENTE'); return crm.get(wb.id).labels; });
    rec('editNativeLabel.cria', () => crm.editNativeLabel('acc1', { id: 'n1', name: 'VIP' }));
    rec('editNativeLabel.renomeia', () => crm.editNativeLabel('acc1', { id: 'n1', name: 'VIP 2' }));
    rec('associateNativeLabel.b', () => crm.associateNativeLabel('acc1', { address: '777@lid', id: 'n1', active: true, channelId: 'primary' }));
    rec('associateNativeLabel.inativo-desconhecido', () => crm.associateNativeLabel('acc1', { address: 'zzz@lid', id: 'n1', active: false }));
    rec('nativeLabels', () => crm.nativeLabels('acc1'));
    rec('nativeForLead.b', () => crm.nativeForLead('acc1', wb.id));
    rec('addSchedule.b', () => crm.addSchedule(wb.id, iso(500), 'Agendada de B', null, 'acc1', { channelId: 'primary', userId: 'u1' }));
    rec('recordTouch.b', () => crm.recordTouch(wb.id, { utm_source: 'meta', occurredAt: iso(31), eventId: 'ev-b' }));
    rec('mescla.a+b', () => crm.receive({ channel: 'whatsapp', address: '5521@s.whatsapp.net', alternate: '777@lid', name: 'Zé Silva', body: 'Depois da mescla', externalId: 'wa2', createdAt: iso(32), account: 'acc1' }));
    rec('leads.apos-mescla', () => crm.leads());
    rec('optedOut.mesclado', () => crm.optedOut(wa.id));
    rec('canonicalId.b', () => crm.canonicalId(wb));
    rec('findContact.wa', () => [crm.findContact('whatsapp', '777@lid'), crm.findContact('demo', 'maria'), crm.findContact('demo', 'nada')]);
    const scoped = rec('receive.wa.escopo', () => crm.receive({ channel: 'whatsapp', address: '888@lid', name: 'Escopo', body: 'Oi canal 2', externalId: 'sc1', createdAt: iso(33), channelId: 'ch2', account: 'acc2' }));
    rec('receive.wa.escopo.mensagem-numero', () => crm.receive({ channel: 'whatsapp', address: '888@lid', alternate: '5599@s.whatsapp.net', body: 'Segunda', externalId: 'sc2', createdAt: iso(34), channelId: 'ch2', account: 'acc2' }));
    rec('getLeadAddress', () => [crm.getLeadAddress(scoped.id, 'ch2'), crm.getLeadAddress(scoped.id, 'ch9'), crm.getLeadAddress(maria.id, 'demo'), crm.getLeadAddress(99999, 'x')]);
    rec('getLeadChannels', () => crm.getLeadChannels(scoped.id));
    rec('receive.wa.midia', () => crm.receive({ channel: 'whatsapp', address: '999@s.whatsapp.net', body: '', externalId: 'md1', createdAt: iso(35), account: 'acc1', media: { bytes: Buffer.from('audio-ficticio'), kind: 'audio', name: 'voz.ogg', mime: 'audio/ogg' } }));
    rec('sync.historico', () => crm.sync([
      { channel: 'whatsapp', address: '999@s.whatsapp.net', body: 'Antiga 1', externalId: 'h1', live: false, createdAt: iso(-100) },
      { channel: 'whatsapp', address: '999@s.whatsapp.net', body: 'Antiga 2', externalId: 'h2', live: false, createdAt: iso(-90), direction: 'out' }
    ]));
    rec('sync.com-erro-reverte', () => crm.sync([{ channel: 'demo', address: 'rev1', body: 'a', externalId: 'rv1' }, null]));
    rec('findContact.revertido', () => crm.findContact('demo', 'rev1'));
    rec('receive.sem-corpo', () => crm.receive({ channel: 'demo', address: 'sem-corpo', externalId: 'sc9', body: null }));

    // --- captura, contato, funil do lead, resultado, atribuição
    rec('captureLead.invalido', () => crm.captureLead({ channel: 'sms', address: 'x' }));
    rec('captureLead.vazio', () => crm.captureLead(null));
    rec('captureLead.email-ruim', () => crm.captureLead({ channel: 'email', address: 'ruim' }));
    rec('captureLead.funil-ruim', () => crm.captureLead({ channel: 'demo', address: 'c0', pipelineId: 'nope' }));
    const cap = rec('captureLead.demo', () => crm.captureLead({ channel: 'demo', address: 'cap1', name: 'Cap', email: 'Cap@Exemplo.Test', traffic: { utm_source: 'google', occurredAt: iso(40), eventId: 'cap-ev' }, channelId: 'demo' }));
    rec('captureLead.email', () => crm.captureLead({ channel: 'email', address: '  Novo@Exemplo.Test ' }));
    rec('captureLead.email-invalido-campo', () => crm.captureLead({ channel: 'demo', address: 'cap2', email: 'x' }));
    rec('captureLead.repetido', () => crm.captureLead({ channel: 'demo', address: 'cap1', traffic: { utm_source: 'bing', occurredAt: iso(41) } }));
    rec('leadsByEmail', () => [crm.leadsByEmail('cap@exemplo.test'), crm.leadsByEmail(' '), crm.leadsByEmail(5), crm.leadsByEmail('NOVO@exemplo.test')]);
    rec('updateLead', () => crm.updateLead(cap.id, { name: 'Cap Novo', email: 'novo@cap.test' }, { userId: 'u1', userName: 'Ana', createdAt: iso(42) }));
    rec('updateLead.inexistente', () => crm.updateLead(99999, { name: 'x' }));
    rec('updateLead.ruim', () => crm.updateLead(cap.id, { name: '', email: 'ruim' }));
    rec('move.pipeline.errado', () => crm.move(cap.id, stagesB[0][0]));
    rec('move.ok', () => crm.move(maria.id, 'proposta', { userId: 'u1', userName: 'Ana', createdAt: iso(43) }));
    rec('move.ganho', () => crm.move(maria.id, 'ganho', { userId: 'u1', userName: 'Ana', createdAt: iso(44) }));
    rec('move.reabre', () => crm.move(maria.id, 'qualificacao', { createdAt: iso(45) }));
    rec('move.igual', () => crm.move(maria.id, 'qualificacao'));
    rec('move.inexistente', () => crm.move(99999, 'novo'));
    rec('moveLeadPipeline', () => crm.moveLeadPipeline(maria.id, pb.id, stagesB[1][0], { userId: 'u1', createdAt: iso(46) }));
    rec('moveLeadPipeline.etapa-ruim', () => crm.moveLeadPipeline(maria.id, pb.id, 'novo'));
    rec('moveLeadPipeline.inativo', () => crm.moveLeadPipeline(maria.id, 'nope', null));
    rec('moveLeadPipeline.volta', () => crm.moveLeadPipeline(maria.id, 'default', null, { createdAt: iso(47) }));
    rec('handoff.liga', () => crm.handoff(joao.id, true, { userId: 'u2', userName: 'Bia', createdAt: iso(48) }));
    rec('handoff.desliga', () => crm.handoff(joao.id, false, { createdAt: iso(49) }));
    rec('handoff.inexistente', () => crm.handoff(99999, true));
    rec('assignLead', () => crm.assignLead(joao.id, { id: 'u3', name: 'Caio' }, { createdAt: iso(50) }));
    rec('assignLead.com-handoff', () => { crm.handoff(joao.id, true, { createdAt: iso(51) }); return crm.assignLead(joao.id, { id: 'u4', email: 'd@x.test' }, { createdAt: iso(52) }); });
    rec('assignLead.remove', () => crm.assignLead(joao.id, null, { createdAt: iso(53) }));
    rec('assignLead.inexistente', () => crm.assignLead(99999, null));
    rec('setOutcome.ganho', () => crm.setOutcome(maria.id, { outcome: 'won', value: '1500.5' }, { userId: 'u1', createdAt: iso(54) }));
    rec('setOutcome.perdido', () => crm.setOutcome(maria.id, { status: 'lost', reason: '  caro  ', value: null }, { createdAt: iso(55) }));
    rec('setOutcome.abre', () => crm.setOutcome(maria.id, { outcome: 'open' }, { createdAt: iso(56) }));
    rec('setOutcome.ruim', () => crm.setOutcome(maria.id, { outcome: 'x' }));
    rec('setOutcome.valor-limite', () => [crm.setOutcome(maria.id, { outcome: 'won', value: 1e12 }, { createdAt: iso(55) }).value]);
    rec('setOutcome.valor-acima', () => crm.setOutcome(maria.id, { outcome: 'won', value: 5e12 }));
    rec('setOutcome.valor-nan', () => crm.setOutcome(maria.id, { outcome: 'won', value: 'abc' }));
    rec('setOutcome.valor-ruim', () => crm.setOutcome(maria.id, { outcome: 'won', value: -1 }));
    rec('recordTouch.sem-dados', () => crm.recordTouch(maria.id, {}));
    rec('recordTouch.inexistente', () => crm.recordTouch(99999, { utm_source: 'x' }));
    rec('recordTouch.ok', () => crm.recordTouch(maria.id, { utm_source: 'facebook', utm_campaign: 'c1', occurredAt: iso(57), eventId: 'ev-m' }));
    rec('recordTouch.repetido', () => crm.recordTouch(maria.id, { utm_source: 'facebook', utm_campaign: 'c1', occurredAt: iso(57), eventId: 'ev-m' }));
    rec('conversionEvents', () => [crm.conversionEvents(), crm.conversionEventsAfter(0, { limit: 1 }), crm.latestLeadEventId(), crm.latestConversionEventId()]);
    rec('conversionEvents.ruim', () => crm.conversionEvents(-1));
    rec('conversionEvents.limite-ruim', () => crm.conversionEvents(0, { limit: 5000 }));

    // --- histórico
    rec('chatHistory', () => crm.chatHistory(maria.id));
    rec('messages', () => crm.messages(wa.id));
    rec('page', () => { const latest = crm.page(wa.id); return [latest, crm.page(wa.id, latest.messages[1]?.id)]; });
    rec('leads', () => crm.leads());
    rec('get.inexistente', () => crm.get(99999));
    rec('analyticsSnapshot', () => crm.analyticsSnapshot());

    // --- anexos, respostas rápidas, fluxos
    const qr = rec('addQuickReply.audio', () => crm.addQuickReply('Saudação', 'Olá!', { bytes: Buffer.from('qr-audio'), kind: 'audio', name: 'qr.ogg', mime: 'audio/ogg' }));
    rec('addQuickReply.texto', () => crm.addQuickReply('abc', 'Texto'));
    rec('quickReplies', () => crm.quickReplies());
    rec('quickReply', () => [crm.quickReply(qr.id), crm.quickReply(99999)]);
    rec('anexos', () => [crm.audio(qr.audio_id), crm.attachment(qr.audio_id), crm.attachment(99999), crm.attachmentAccess(qr.audio_id)]);
    rec('deleteQuickReply', () => crm.deleteQuickReply(qr.id));
    const flow = rec('addFlow', () => crm.addFlow('Boas-vindas', [{ body: 'a', audio_id: null, delay: 0 }, { body: 'b', audio_id: null, delay: 60 }]));
    rec('flows', () => [crm.flows(), crm.flow(flow.id), crm.flow(99999)]);

    // --- automação, fila e campanhas
    const cfgBase = { welcomeEnabled: true, welcome: 'Olá, tudo bem?', graphEnabled: true, ai: { enabled: true }, graph: {
      trigger: 'first', start: 'n1', nodes: [
        { id: 'n1', audio_id: null, format: 'numbered', body: 'Menu', options: [{ label: 'Preço', word: '1', next: 'n2' }, { label: 'Outro', word: '*', next: 'n3' }] },
        { id: 'n2', audio_id: null, format: 'text', body: 'Preço: R$ 10', options: [], next: 'n3' },
        { id: 'n3', audio_id: null, format: 'text', body: 'Fim', options: [] }
      ] } };
    rec('saveAutoConfig.acc1', () => crm.saveAutoConfig('acc1', cfgBase));
    rec('saveAutoConfig.acc3', () => crm.saveAutoConfig('acc3', { graphEnabled: true, graph: { trigger: 'keyword', keyword: 'menu', start: 'l1', nodes: [
      { id: 'l1', audio_id: null, format: 'list', body: 'Escolha', options: [{ label: 'A', word: 'a', next: 'l2' }] },
      { id: 'l2', audio_id: null, format: 'text', body: 'ok', options: [] }] } }));
    rec('saveAutoConfig.acc4', () => crm.saveAutoConfig('acc4', { ai: { enabled: true } }));
    rec('autoConfig', () => [crm.autoConfig('acc1'), crm.autoConfig('naoexiste')]);
    rec('configs', () => crm.configs());
    const carla = rec('receive.acc1.primeiro', () => crm.receive({ channel: 'whatsapp', address: '5531@s.whatsapp.net', body: 'Oi', externalId: 'ca1', createdAt: iso(60), account: 'acc1' }));
    rec('schedules.carla', () => crm.schedules(carla.id));
    const due = iso(61);
    const job1 = rec('nextSchedule.1', () => crm.nextSchedule(due, 'acc1'));
    rec('claimSchedule.1', () => crm.claimSchedule(job1.id));
    rec('listForJob.numerada', () => crm.listForJob(job1));
    rec('finishSchedule.1', () => crm.finishSchedule(job1, 'ext-1', T0 + 62000, { id: 'u1', name: 'Ana' }));
    rec('finishSchedule.reserva-ausente', () => crm.finishSchedule(job1, 'ext-x'));
    const job2 = rec('nextSchedule.2', () => crm.nextSchedule(due, 'acc1'));
    rec('claimSchedule.2', () => crm.claimSchedule(job2.id));
    rec('finishSchedule.2', () => crm.finishSchedule(job2, 'ext-2', T0 + 63000));
    rec('receive.acc1.resposta-1', () => crm.receive({ channel: 'whatsapp', address: '5531@s.whatsapp.net', body: '1', externalId: 'ca2', createdAt: iso(64), account: 'acc1' }));
    const job3 = rec('nextSchedule.3', () => crm.nextSchedule(due, 'acc1'));
    rec('claimSchedule.3', () => crm.claimSchedule(job3?.id));
    rec('finishSchedule.3', () => crm.finishSchedule(job3, 'ext-3', T0 + 65000));
    rec('schedules.carla.depois', () => crm.schedules(carla.id));
    const dani = rec('receive.acc3.menu', () => crm.receive({ channel: 'whatsapp', address: '5532@s.whatsapp.net', body: 'menu', externalId: 'd1', createdAt: iso(70), account: 'acc3' }));
    const list1 = rec('nextSchedule.lista', () => crm.nextSchedule(iso(71), 'acc3'));
    rec('claimSchedule.lista', () => crm.claimSchedule(list1.id));
    rec('listForJob.antes', () => crm.listForJob(list1));
    rec('finishSchedule.lista', () => crm.finishSchedule(list1, 'ext-l', T0 + 72000));
    rec('listForJob.livre', () => [crm.listForJob({ ...list1, automation_kind: 'ai' }), crm.listForJob({ ...list1, id: 424242 })]);
    rec('receive.acc3.linha', () => crm.receive({ channel: 'whatsapp', address: '5532@s.whatsapp.net', body: 'A', externalId: 'd2', createdAt: iso(73), account: 'acc3', listRowId: 'inbox:' + list1.id + ':1' }));
    rec('receive.acc3.sair', () => crm.receive({ channel: 'whatsapp', address: '5532@s.whatsapp.net', body: 'sair', externalId: 'd3', createdAt: iso(74), account: 'acc3' }));
    rec('optedOut.dani', () => [crm.optedOut(dani.id), crm.optedOut(carla.id)]);
    const eva = rec('receive.acc4.ia', () => crm.receive({ channel: 'whatsapp', address: '5533@s.whatsapp.net', body: 'Quanto custa?', externalId: 'ev1', createdAt: iso(80), account: 'acc4' }));
    rec('aiHistory', () => crm.aiHistory(eva.id, 'acc4'));
    const iaJob = rec('nextSchedule.ia', () => crm.nextSchedule(iso(81), 'acc4'));
    rec('skipAi.sem-reserva', () => crm.skipAi(iaJob.id));
    rec('claimSchedule.ia', () => crm.claimSchedule(iaJob.id));
    rec('skipAi', () => crm.skipAi(iaJob.id));
    rec('receive.acc4.midia-indisponivel', () => crm.receive({ channel: 'whatsapp', address: '5534@s.whatsapp.net', body: '', externalId: 'ev2', createdAt: iso(82), account: 'acc4', mediaUnavailable: true }));
    rec('saveAutoConfig.desliga-acc4', () => crm.saveAutoConfig('acc4', {}));
    rec('saveAutoConfig.desliga-acc1', () => crm.saveAutoConfig('acc1', { welcomeEnabled: false }));
    rec('retireLegacyAutomation', () => crm.retireLegacyAutomation());

    const stepsFlow = [{ body: 'p1', audio_id: null, delay: 0 }, { body: 'p2', audio_id: null, delay: 30 }];
    rec('startFlow', () => crm.startFlow(joao.id, 'demo', stepsFlow, iso(90), { userId: 'u1', channelId: 'demo' }));
    const camp = rec('startCampaign', () => crm.startCampaign('demo', 'Campanha', [maria.id, joao.id], stepsFlow, 30, 3600, T0 + 100000));
    rec('campaigns', () => crm.campaigns('demo'));
    const c1 = rec('nextSchedule.campanha-fluxo', () => crm.nextSchedule(iso(100), 'demo'));
    rec('claimSchedule.c1', () => crm.claimSchedule(c1.id));
    rec('finishSchedule.campanha', () => crm.finishSchedule(c1, 'ext-c1', T0 + 101000));
    for (let i = 0; i < 1; i++) {
      const next = crm.nextSchedule(iso(150 + i * 30), 'demo');
      rec('campanha.volta.' + i, () => {
        if (!next) return null;
        crm.claimSchedule(next.id);
        crm.finishSchedule(next, 'ext-volta-' + i, T0 + (150 + i * 30) * 1000);
        return next;
      });
    }
    rec('schedules.joao', () => crm.schedules(joao.id));
    const c2 = rec('nextSchedule.c2', () => crm.nextSchedule(iso(170), 'demo'));
    rec('claimSchedule.c2', () => crm.claimSchedule(c2.id));
    rec('flagUncertain', () => crm.flagUncertain(c2.id));
    rec('schedules.maria', () => crm.schedules(maria.id));
    rec('cancelCampaign', () => crm.cancelCampaign('demo', camp));
    rec('cancelCampaign.outra-conta', () => crm.cancelCampaign('outra', camp));
    const s1 = rec('addSchedule.joao', () => crm.addSchedule(joao.id, iso(200), 'Manual', null, 'demo', { channelId: 'demo', userId: 'u1' }));
    rec('addSchedule.sem-ator', () => crm.addSchedule(joao.id, iso(210), 'Sem ator', null, 'demo'));
    rec('blockSchedule', () => [crm.blockSchedule(s1.id, 'conta_desconectada'), crm.blockSchedule(s1.id, 'de novo'), crm.blockSchedule(99999, 'x')]);
    rec('cancelSchedule.bloqueada', () => crm.cancelSchedule(joao.id, s1.id));
    rec('cancelSchedule.sem-id', () => [crm.cancelSchedule(joao.id, null), crm.cancelSchedule(joao.id, 'intent-desconhecida')]);
    const run = rec('startFlow.run', () => crm.startFlow(maria.id, 'demo', stepsFlow, iso(300), { userId: 'u1' }));
    const runJobs = crm.schedules(maria.id).filter(row => row.run_id === run);
    rec('cancelSchedule.por-run', () => crm.cancelSchedule(maria.id, runJobs[0]?.id));
    rec('recoverSchedules.preparo', () => {
      crm.addSchedule(joao.id, iso(310), 'Recuperar', null, 'demo');
      const next = crm.nextSchedule(iso(400), 'demo');
      crm.claimSchedule(next.id);
      return next.id;
    });
    rec('recoverSchedules', () => crm.recoverSchedules());
    rec('schedules.joao.final', () => crm.schedules(joao.id));

    // --- saídas e restauração
    rec('recordOutbound.audio', () => crm.recordOutbound(joao.id, 'o-audio', 'Áudio', false, { bytes: Buffer.from('saida'), kind: 'audio', name: 's.ogg', mime: 'audio/ogg' }, 'demo', { createdAt: iso(500), userId: 'u1', userName: 'Ana', channelId: 'demo' }));
    rec('recordOutbound.automacao', () => crm.recordOutbound(joao.id, 'o-auto', 'Auto', false, null, 'demo', { createdAt: iso(501), senderKind: 'automation' }));
    rec('restoreConfirmedOutbound.ruim', () => crm.restoreConfirmedOutbound(0, joao.id, 'r0', 'x', 'demo', {}));
    rec('restoreConfirmedOutbound.midia', () => crm.restoreConfirmedOutbound(9001, joao.id, 'r1', 'Restaurada', 'demo', { createdAt: iso(502), userId: 'u1', userName: 'Ana' }, { id: 9100, bytes: Buffer.from('midia'), kind: 'audio', name: 'r.ogg', mime: 'audio/ogg' }));
    rec('restoreConfirmedOutbound.agendada', () => crm.restoreConfirmedOutbound(9002, joao.id, 'r2', 'Agendada restaurada', 'demo', { createdAt: iso(503), userId: 'u1' }, null, { pending: true, intentId: 'intent-1', leadId: joao.id, status: 'sent', reason: null, dueAt: iso(503), body: 'Agendada restaurada', actorId: 'u1' }));
    rec('schedules.restaurada', () => crm.schedules(joao.id));
    rec('cancelSchedule.por-intencao', () => crm.cancelSchedule(joao.id, 'intent-1'));
    const pend = rec('addSchedule.para-restaurar', () => crm.addSchedule(joao.id, iso(600), 'Pendente demo', null, 'demo', { channelId: 'demo', userId: 'u1' }));
    rec('restoreScheduleState.status-ruim', () => crm.restoreScheduleState({ id: pend.id, leadId: joao.id, status: 'pending' }));
    rec('restoreScheduleState.divergente', () => crm.restoreScheduleState({ id: 99999, leadId: joao.id, status: 'sent', reason: null }));
    rec('restoreScheduleState.ok', () => crm.restoreScheduleState({ id: pend.id, leadId: joao.id, status: 'cancelled', reason: 'motivo' }));
    rec('associateNativeLabel.desassocia-existente', () => crm.associateNativeLabel('acc1', { address: '5521@s.whatsapp.net', id: 'n1', active: false }));
    const tarde = rec('captureLead.sem-origem', () => crm.captureLead({ channel: 'demo', address: 'tarde1' }));
    rec('recordTouch.atribui-depois', () => crm.recordTouch(tarde.id, { utm_source: 'google', occurredAt: iso(510), eventId: 'tarde-ev' }));
    rec('get.tarde', () => crm.get(tarde.id));
    const trabalhado = rec('captureLead.trabalhado', () => crm.captureLead({ channel: 'demo', address: 'tarde2' }));
    rec('recordOutbound.trabalhado', () => crm.recordOutbound(trabalhado.id, 'o-tarde', 'Oi', false, null, 'demo', { createdAt: iso(511) }));
    rec('recordTouch.trabalhado', () => crm.recordTouch(trabalhado.id, { utm_source: 'google', occurredAt: iso(512), eventId: 'tarde2-ev' }));
    rec('get.trabalhado', () => crm.get(trabalhado.id));
    rec('receive.nome-sem-mescla', () => crm.receive({ channel: 'whatsapp', address: '5541@s.whatsapp.net', body: 'sem nome', externalId: 'nm1', createdAt: iso(513) }));
    rec('receive.nome-real', () => crm.receive({ channel: 'whatsapp', address: '4141@lid', name: 'Nome Real', body: 'com nome', externalId: 'nm2', createdAt: iso(514) }));
    rec('mescla.nome', () => crm.receive({ channel: 'whatsapp', address: '5541@s.whatsapp.net', alternate: '4141@lid', body: 'juntou', externalId: 'nm3', createdAt: iso(515) }));
    rec('label.remover', () => { crm.label(wb.id, 'remove', 'quente'); return crm.get(wb.id)?.labels; });
    rec('editNativeLabel.apaga', () => crm.editNativeLabel('acc1', { id: 'n1', deleted: true }));
    rec('nativeLabels.apos-apagar', () => [crm.nativeLabels('acc1'), crm.nativeForLead('acc1', wb.id)]);
    rec('arquiva-funil-com-leads', () => crm.archivePipeline(pb.id));
    rec('analyticsSnapshot.final', () => crm.analyticsSnapshot());
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
    log.push(['notificacoes', notes]);
  } finally {
    crm.close();
  }

  // Segunda instância: automações externas (opt-out tratado fora da fila).
  const externa = openCrm(':memory:', { externalAutomations: true });
  try {
    for (const [index, body] of ['Oi', 'sair', 'PARE', 'quero sair', 'Cancelar inscrição'].entries()) {
      rec('externa.' + body, () => {
        const lead = externa.receive({ channel: 'whatsapp', address: `55${index}@s.whatsapp.net`, body, externalId: 'x' + index, createdAt: iso(1000 + index), account: 'acc1' });
        return [lead.id, externa.optedOut(lead.id)];
      });
    }
    rec('externa.listaRow', () => {
      const lead = externa.receive({ channel: 'whatsapp', address: '5599@s.whatsapp.net', body: 'sair', externalId: 'xl', createdAt: iso(1010), account: 'acc1', listRowId: 'inbox:1:1' });
      return externa.optedOut(lead.id);
    });
  } finally { externa.close(); }

  const tables = dumpTables(file);
  rmSync(folder, { recursive: true, force: true });
  return { log, tables };
}

test('retrato do crm: API pública e tabelas finais permanecem idênticas', async () => {
  mock.timers.enable({ apis: ['Date'], now: T0 });
  // Identificadores previsíveis: a ordem de desempate por id deixa de depender de sorteio.
  let sequence = 0;
  const original = crypto.randomUUID;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
  syncBuiltinESMExports();
  let result;
  try { result = await script(); } finally {
    crypto.randomUUID = original;
    syncBuiltinESMExports();
    mock.timers.reset();
  }
  const text = mask(JSON.stringify(result, plain, 1));
  const atual = JSON.parse(text);
  if (process.env.CRM_RETRATO_GRAVAR === '1') {
    writeFileSync(FIXTURE, text + '\n');
    return;
  }
  const gravado = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  assert.deepEqual(atual.log.map(item => item[0]), gravado.log.map(item => item[0]));
  for (const [index, [label, value]] of atual.log.entries()) assert.deepEqual(value, gravado.log[index][1], `passo ${label}`);
  assert.deepEqual(Object.keys(atual.tables), Object.keys(gravado.tables));
  for (const table of Object.keys(gravado.tables)) assert.deepEqual(atual.tables[table], gravado.tables[table], `tabela ${table}`);
});
