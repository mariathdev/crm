import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleWorkflow, prepareWorkflowInput, WorkflowAccessError } from '../../src/workflow/access.js';
import { validateGraph } from '../../src/workflow/index.js';

const editor = { id: 'automation-editor', permissions: ['automations.view', 'automations.manage'] };
const viewer = { id: 'automation-viewer', permissions: ['automations.view', 'integrations.view'] };
const integrationEditor = { id: 'integration-editor', permissions: ['automations.manage', 'integrations.manage'] };
const flow = {
  id: 'flow-fixture', name: 'Novo lead', enabled: false, trigger: { type: 'manual' },
  graph: { start: 'message', nodes: [
    { id: 'message', type: 'message', title: 'Dar boas-vindas', body: 'Olá!', x: 100, y: 100, next: 'http' },
    { id: 'http', type: 'http', title: 'Enviar para ferramenta', url: 'https://api.example.com/hooks?api_key=fixture-secret', method: 'POST', headers: { Authorization: 'Bearer fixture-private-token' }, body: '{"private":"fixture-body-secret","name":"{{name}}"}', x: 400, y: 100, next: 'success', error: 'failure' },
    { id: 'success', type: 'stop', title: 'Concluir', x: 700, y: 100, next: null },
    { id: 'failure', type: 'handoff', title: 'Atendimento humano', x: 700, y: 350, next: null }
  ] }
};
const http = value => value.graph.nodes.find(node => node.id === 'http');
const denied = error => error instanceof WorkflowAccessError && error.status === 403 && error.code === 'permission_denied' && !error.message.includes('fixture-');

test('quem apenas visualiza integrações não recebe URL, query, cabeçalhos ou corpo HTTP', () => {
  for (const user of [editor, viewer, { permissions: [] }, undefined]) {
    const visible = visibleWorkflow(user, flow);
    assert.equal(http(visible).url, ''); assert.deepEqual(http(visible).headers, {}); assert.equal(http(visible).body, '');
    assert.equal(http(visible).credentialsHidden, true);
    assert.ok(!JSON.stringify(visible).includes('fixture-secret')); assert.ok(!JSON.stringify(visible).includes('fixture-private-token')); assert.ok(!JSON.stringify(visible).includes('fixture-body-secret'));
    assert.deepEqual(visible.graph.nodes[0], flow.graph.nodes[0]);
    visible.graph.nodes[0].body = 'Alterado';
    assert.equal(flow.graph.nodes[0].body, 'Olá!'); assert.equal(http(flow).headers.Authorization, 'Bearer fixture-private-token');
  }
});

test('gerenciar integrações permite ler configuração completa em uma cópia independente', () => {
  const visible = visibleWorkflow(integrationEditor, flow);
  assert.deepEqual(visible, flow); assert.notEqual(visible, flow); assert.notEqual(http(visible).headers, http(flow).headers);
});

test('salvar formulário redigido preserva credenciais e permite editar mensagens, posições e conexões', () => {
  const submitted = visibleWorkflow(editor, flow);
  submitted.name = 'Novo nome'; submitted.graph.nodes[0].body = 'Bem-vindo!';
  Object.assign(http(submitted), { x: 510, y: 250, next: 'failure', error: 'success' });
  const prepared = prepareWorkflowInput(editor, submitted, flow);
  assert.equal(prepared.name, 'Novo nome'); assert.equal(prepared.graph.nodes[0].body, 'Bem-vindo!');
  assert.equal(http(prepared).url, http(flow).url); assert.deepEqual(http(prepared).headers, http(flow).headers); assert.equal(http(prepared).body, http(flow).body);
  assert.equal(http(prepared).method, 'POST'); assert.equal(http(prepared).x, 510); assert.equal(http(prepared).y, 250);
  assert.equal(http(prepared).next, 'failure'); assert.equal(http(prepared).error, 'success');
  assert.equal(Object.hasOwn(http(prepared), 'credentialsHidden'), false);
  assert.equal(http(submitted).url, ''); assert.equal(http(flow).x, 400);
  const validated = validateGraph(prepared.graph);
  assert.equal(http({ graph: validated }).headers.Authorization, http(flow).headers.Authorization);
  assert.equal(http({ graph: validated }).error, 'success');
});

test('campos HTTP omitidos preservam o anterior; método e outros campos protegidos não são substituídos', () => {
  const submitted = structuredClone(flow);
  const request = http(submitted);
  delete request.url; delete request.headers; delete request.body; delete request.next;
  request.method = 'GET'; request.title = 'Mudança não permitida'; request.unknownSetting = 'injected';
  const prepared = prepareWorkflowInput(editor, submitted, flow);
  assert.deepEqual(http(prepared), http(flow));
  http(prepared).headers.Authorization = 'Mutação da cópia';
  assert.equal(http(flow).headers.Authorization, 'Bearer fixture-private-token');
});

test('tentativa de escrever qualquer configuração HTTP é negada sem confirmar valores existentes', () => {
  const patches = [
    { url: 'https://other.example.com' }, { url: http(flow).url }, { url: ' ' }, { url: null },
    { headers: { Authorization: 'Bearer new-token' } }, { headers: http(flow).headers }, { headers: [] }, { headers: null },
    { body: '{"changed":true}' }, { body: http(flow).body }, { body: {} }, { body: null }
  ];
  for (const patch of patches) {
    const submitted = visibleWorkflow(editor, flow);
    Object.assign(http(submitted), patch);
    assert.throws(() => prepareWorkflowInput(editor, submitted, flow), denied);
  }
});

test('um editor de automações não cria, duplica ou converte outro ID em bloco HTTP', () => {
  const newFlow = visibleWorkflow(editor, flow);
  assert.throws(() => prepareWorkflowInput(editor, newFlow), denied);
  const duplicated = visibleWorkflow(editor, flow);
  duplicated.graph.nodes.push({ ...http(duplicated), id: 'new-http' });
  assert.throws(() => prepareWorkflowInput(editor, duplicated, flow), denied);
  const converted = visibleWorkflow(editor, flow);
  Object.assign(converted.graph.nodes[0], { type: 'http', url: '', headers: {}, body: '' });
  assert.throws(() => prepareWorkflowInput(editor, converted, flow), denied);
});

test('remover um HTTP ou substituí-lo por outro tipo continua permitido a quem gerencia automações', () => {
  const removed = visibleWorkflow(editor, flow);
  removed.graph.nodes = removed.graph.nodes.filter(node => node.type !== 'http');
  removed.graph.nodes[0].next = 'success'; removed.graph.nodes = removed.graph.nodes.filter(node => node.id !== 'failure');
  const prepared = prepareWorkflowInput(editor, removed, flow);
  assert.equal(prepared.graph.nodes.some(node => node.type === 'http'), false);
  assert.ok(validateGraph(prepared.graph));
  const converted = visibleWorkflow(editor, flow);
  Object.assign(http(converted), { type: 'message', body: 'Nova mensagem' });
  assert.equal(http(prepareWorkflowInput(editor, converted, flow)).body, 'Nova mensagem');
});

test('permissão explícita de integração permite configuração e criação sem transformação', () => {
  const submitted = structuredClone(flow);
  http(submitted).url = 'https://new.example.com';
  assert.equal(prepareWorkflowInput(integrationEditor, submitted), submitted);
  assert.equal(prepareWorkflowInput(integrationEditor, submitted, flow), submitted);
  const noHttp = { graph: { nodes: [{ id: 'new-message', type: 'message', body: 'Oi' }] } };
  assert.deepEqual(prepareWorkflowInput(editor, noHttp), noHttp);
});

test('fluxos vazios e entradas inválidas seguem para a validação do domínio sem mutação', () => {
  for (const value of [null, undefined, {}, { graph: null }, { graph: { nodes: null } }]) {
    assert.deepEqual(visibleWorkflow(editor, value), value);
    assert.deepEqual(prepareWorkflowInput(editor, value, flow), value);
  }
});
