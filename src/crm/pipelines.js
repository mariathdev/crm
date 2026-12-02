import { randomUUID } from 'node:crypto';
import { checkedRoutingRules, choosePipeline, defaultPipelineStages as defaultStages } from '../pipelines/routing.js';

// Funis, etapas e regras de distribuição: validação, gravação e escolha do funil de entrada de um contato.
export function createPipelines({ db, transaction }) {
  const addStage = db.prepare('INSERT INTO pipeline_stages(id,name,position,pipeline_id,outcome) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,position=excluded.position,outcome=excluded.outcome WHERE pipeline_stages.pipeline_id=excluded.pipeline_id');
  const selectStages = db.prepare('SELECT id,name FROM pipeline_stages WHERE pipeline_id=? ORDER BY position,id');
  const pipeline = (pipelineId='default') => selectStages.all(pipelineId).map(({id,name})=>[id,name]);
  if (!pipeline().length) {
    transaction(() => {
      if (pipeline().length) return;
      for (const [position, [id, name]] of defaultStages.entries()) {
        addStage.run(id, name, position, 'default', id === 'ganho' ? 'won' : null);
      }
    });
  }
  const defaultPipelineId = () => db.prepare('SELECT id FROM pipelines WHERE is_default=1 AND active=1').get()?.id || 'default';
  const pipelineError = (message,status=400) => {throw Object.assign(new Error(message),{status,code:'invalid_pipeline'});};
  function getPipeline(id) {
    if(typeof id!=='string'||!id||id.length>100)pipelineError('Informe um funil válido.');
    const row=db.prepare('SELECT * FROM pipelines WHERE id=?').get(id);
    if(!row)pipelineError('Funil não encontrado.',404);
    return {id:row.id,name:row.name,description:row.description,color:row.color,isDefault:Boolean(row.is_default),active:Boolean(row.active),createdAt:row.created_at,updatedAt:row.updated_at,stages:pipeline(id),stageDetails:db.prepare('SELECT id,name,position,outcome FROM pipeline_stages WHERE pipeline_id=? ORDER BY position,id').all(id),leadCount:db.prepare('SELECT count(*) AS count FROM leads WHERE pipeline_id=?').get(id).count};
  }
  function listPipelines({includeArchived=false}={}){return db.prepare('SELECT id FROM pipelines WHERE active=1 OR ?=1 ORDER BY is_default DESC,created_at,id').all(Number(includeArchived)).map(row=>getPipeline(row.id));}
  function checkedPipelineInput(data,previous={}) {
    if(!data||typeof data!=='object'||Array.isArray(data))pipelineError('Preencha um funil válido.');
    if(data.name!==undefined&&typeof data.name!=='string'||data.description!==undefined&&typeof data.description!=='string')pipelineError('Nome e descrição do funil devem ser texto.');
    const name=data.name===undefined?previous.name:data.name.trim(),description=data.description===undefined?previous.description||'':data.description.trim(),color=data.color===undefined?previous.color||'#2463F4':data.color;
    if(!name||name.length>80||description.length>500||typeof color!=='string'||!/^#[a-f0-9]{6}$/i.test(color))pipelineError('Informe nome de até 80 caracteres, descrição de até 500 e uma cor válida.');
    if(data.isDefault!==undefined&&typeof data.isDefault!=='boolean'||data.active!==undefined&&typeof data.active!=='boolean')pipelineError('Confira o estado e o padrão do funil.');
    return {name,description,color};
  }
  function stageRows(input,pipelineId) {
    if(!Array.isArray(input)||!input.length||input.length>40)pipelineError('Use de 1 a 40 etapas por funil.');
    const names=new Set(),ids=new Set();
    return input.map((item,position)=>{
      const raw=Array.isArray(item)?{id:item[0],name:item[1]}:typeof item==='string'?{name:item}:item;
      if(!raw||typeof raw!=='object')pipelineError('Preencha as etapas do funil.');
      const name=typeof raw.name==='string'?raw.name.trim():'';
      const key=name.normalize('NFC').toLocaleLowerCase('pt-BR');
      if(!name||name.length>48||names.has(key))pipelineError('Use nomes diferentes de até 48 caracteres para as etapas.');names.add(key);
      const id=raw.id||randomUUID();if(typeof id!=='string'||!id||id.length>100||ids.has(id))pipelineError('Use identificadores de etapas válidos e únicos.');ids.add(id);
      const existing=db.prepare('SELECT pipeline_id,outcome FROM pipeline_stages WHERE id=?').get(id);
      if(existing&&existing.pipeline_id!==pipelineId)pipelineError('Esta etapa pertence a outro funil.');
      const outcome=raw.outcome===undefined?existing?.outcome??null:raw.outcome;
      if(outcome!==null&&!['won','lost'].includes(outcome))pipelineError('O resultado da etapa precisa ser ganho, perdido ou vazio.');
      return {id,name,position,outcome};
    });
  }
  function savePipelineStages(rows,pipelineId='default') {
    return transaction(() => {
      const target = getPipeline(pipelineId);
      if (!target.active) pipelineError('Reative o funil antes de editar suas etapas.');
      const normalized = stageRows(rows, pipelineId);
      const ids = new Set(normalized.map(row => row.id));
      if (target.stages.some(([id]) => !ids.has(id))) pipelineError('Mantenha as etapas existentes para preservar o histórico.');
      for (const row of normalized) addStage.run(row.id, row.name, row.position, pipelineId, row.outcome);
      return getPipeline(pipelineId);
    });
  }
  function savePipeline(rows, pipelineId) {
    return savePipelineStages(rows, pipelineId).stages;
  }
  function createPipeline(data={}) {
    const checked=checkedPipelineInput(data),id=randomUUID(),time=new Date().toISOString();
    return transaction(() => {
      const rows = stageRows(data.stages || defaultStages.map(([key, name]) => ({ name, outcome: key === 'ganho' ? 'won' : null })), id);
      if (data.isDefault) db.prepare('UPDATE pipelines SET is_default=0').run();
      db.prepare('INSERT INTO pipelines VALUES(?,?,?,?,?,1,?,?)').run(id, checked.name, checked.description, checked.color, Number(data.isDefault === true), time, time);
      for (const row of rows) addStage.run(row.id, row.name, row.position, id, row.outcome);
      return getPipeline(id);
    });
  }
  function updatePipeline(id,data) {
    return transaction(() => {
      const previous = getPipeline(id);
      const checked = checkedPipelineInput(data, previous);
      if (data.isDefault === true && (data.active === false || data.active === undefined && !previous.active)) {
        pipelineError('O funil padrão precisa estar ativo. Reative-o antes de defini-lo como padrão.');
      }
      if (data.active === false) return archivePipelineInTransaction(previous);
      if (data.isDefault === false && previous.isDefault) pipelineError('Escolha outro funil padrão antes de remover este padrão.');
      if (data.isDefault) db.prepare('UPDATE pipelines SET is_default=0').run();
      db.prepare('UPDATE pipelines SET name=?,description=?,color=?,is_default=?,active=?,updated_at=? WHERE id=?')
        .run(checked.name, checked.description, checked.color, Number(data.isDefault ?? previous.isDefault),
          Number(data.active ?? previous.active), new Date().toISOString(), id);
      return getPipeline(id);
    });
  }
  function archivePipelineInTransaction({ id, isDefault, leadCount }) {
    if (isDefault) pipelineError('O funil padrão não pode ser arquivado.');
    if (leadCount) pipelineError('Transfira os leads deste funil antes de arquivá-lo.');
    db.prepare('UPDATE pipelines SET active=0,updated_at=? WHERE id=?').run(new Date().toISOString(), id);
    db.prepare('UPDATE pipeline_routing_rules SET enabled=0 WHERE pipeline_id=?').run(id);
    return getPipeline(id);
  }
  function archivePipeline(id) {
    return transaction(() => archivePipelineInTransaction(getPipeline(id)));
  }
  function routingRules(){return db.prepare('SELECT * FROM pipeline_routing_rules ORDER BY priority,id').all().map(row=>({id:row.id,name:row.name,enabled:Boolean(row.enabled),priority:row.priority,pipelineId:row.pipeline_id,stageId:row.stage_id,conditions:JSON.parse(row.conditions)}));}
  function saveRoutingRules(input) {
    return transaction(() => {
      const rules = checkedRoutingRules(input, listPipelines({ includeArchived: true }));
      db.prepare('DELETE FROM pipeline_routing_rules').run();
      const insertRule = db.prepare('INSERT INTO pipeline_routing_rules VALUES(?,?,?,?,?,?,?)');
      for (const rule of rules) {
        insertRule.run(rule.id, rule.name, Number(rule.enabled), rule.priority, rule.pipelineId, rule.stageId, JSON.stringify(rule.conditions));
      }
      return routingRules();
    });
  }
  function previewRouting(input={}){if(!input||typeof input!=='object'||Array.isArray(input))pipelineError('Informe os campos de origem para testar a distribuição.');return choosePipeline(routingRules(),input,listPipelines(),defaultPipelineId());}
  const terminalStage = (pipelineId,outcome) => db.prepare('SELECT id FROM pipeline_stages WHERE pipeline_id=? AND outcome=? ORDER BY position LIMIT 1').get(pipelineId,outcome)?.id;

  return { pipeline, defaultPipelineId, pipelineError, getPipeline, listPipelines, savePipelineStages, savePipeline, createPipeline, updatePipeline, archivePipeline, routingRules, saveRoutingRules, previewRouting, terminalStage };
}
