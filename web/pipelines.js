import { icon } from './icons.js';

const make=(tag,text,cls)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;};
const button=(text,fn,cls='pc-button')=>{const node=make('button',text,cls);node.type='button';node.onclick=fn;return node;};
const field=(label,control,help)=>{const wrap=make('label',undefined,'pc-field');wrap.append(make('span',label),control);if(help)wrap.append(make('small',help));return wrap;};
const textInput=(value='',placeholder='')=>{const node=make('input');node.type='text';node.value=value;node.placeholder=placeholder;return node;};
const select=(entries,value)=>{const node=make('select');for(const [id,label]of entries){const option=make('option',label);option.value=id;node.append(option);}if(value!==undefined)node.value=value;return node;};
const can=capability=>Boolean(window.crmAccess?.can?.(capability)??window.crmSessionUser?.()?.permissions?.includes(capability));
const normalizeStages=value=>(Array.isArray(value)?value:[]).map(item=>Array.isArray(item)?[item[0],item[1]]:[item.id,item.name]);
let catalog=[],defaultId='default',loading,center,body,feedback,currentTab='pipelines',rules=[],rulesDirty=false,centerEpoch=0;
let canManageCatalog=true,canManageRouting=true,routingArchive=false,routingAvailable=false,routingDestinations=[];
let routingDraftVersion=0,pendingRoutingWrite;
let routingActivation=null,pendingActivation;

async function api(path,method='GET',data,extraHeaders={}){
 const response=await fetch('/api'+path,{method,credentials:'same-origin',cache:'no-store',
  ...(data!==undefined?{headers:{'Content-Type':'application/json',...extraHeaders},body:JSON.stringify(data)}:{})});
 const result=await response.json().catch(()=>({}));
 if(!response.ok)throw new Error(result.error||'Não foi possível concluir esta ação.');
 return result;
}
export function setPipelineCatalog(value,defaultPipelineId){
 const rows=Array.isArray(value)?value:value?.pipelines;
 if(Array.isArray(rows))catalog=rows.map(item=>({...item,stages:normalizeStages(item.stages)}));
 defaultId=defaultPipelineId||value?.defaultPipelineId||catalog.find(item=>item.isDefault)?.id||catalog[0]?.id||'default';
 if(typeof value?.canManageCatalog==='boolean')canManageCatalog=value.canManageCatalog;
 if(typeof value?.canManageRouting==='boolean')canManageRouting=value.canManageRouting;
 if(typeof value?.routingArchive==='boolean')routingArchive=value.routingArchive;
 if(!canManageRouting&&!routingArchive)document.getElementById('manage-pipeline-routing')?.remove();
 return catalog;
}
export function getPipelineCatalog(){return catalog;}
export function getDefaultPipelineId(){return defaultId;}
export function pipelineStages(id,fallback=[]){return catalog.find(item=>item.id===(id||defaultId))?.stages||normalizeStages(fallback);}
export async function loadPipelineCatalog(){if(!loading)loading=api('/pipelines').then(value=>setPipelineCatalog(value)).finally(()=>{loading=undefined;});return loading;}
function changed(){window.dispatchEvent(new CustomEvent('crm:pipelines-changed',{detail:{pipelines:catalog,defaultPipelineId:defaultId}}));}
function report(message='',error=false){if(!feedback)return;feedback.textContent=message;feedback.hidden=!message;feedback.dataset.error=String(error);}
function dialog(title,copy,mayClose=()=>true){const panel=make('dialog',undefined,'pipeline-dialog');panel.setAttribute('aria-label',title);const header=make('header',undefined,'pc-dialog-header'),heading=make('div');heading.append(make('p','FOLLOW LEADZ · FUNIS COMERCIAIS','pc-eyebrow'),make('h2',title),make('p',copy,'pc-description'));const requestClose=()=>{if(mayClose())panel.close();};const close=button('',requestClose,'pc-icon-button');close.append(icon('x'));close.setAttribute('aria-label','Fechar '+title);header.append(heading,close);panel.append(header);panel.addEventListener('close',()=>panel.remove(),{once:true});panel.addEventListener('cancel',event=>{if(!mayClose())event.preventDefault();});panel.addEventListener('click',event=>{if(event.target!==panel)return;const bounds=panel.getBoundingClientRect();if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)requestClose();});document.body.append(panel);return panel;}
function note(text,cls='pc-note'){const node=make('p',text,cls);node.prepend(icon('help'));return node;}
function rowActions(){return make('div',undefined,'pc-actions');}
function errorBox(){const node=make('p',undefined,'pc-feedback');node.hidden=true;node.setAttribute('role','status');return node;}
function showError(node,message){node.textContent=message||'';node.hidden=!message;}
async function refreshCenter(){
 const epoch=++centerEpoch, current=()=>epoch===centerEpoch&&center?.open;
 if(routingArchive){
  body.replaceChildren();
  rules=[];
  routingDestinations=[];
  routingAvailable=false;
  routingDraftVersion=0;
  pendingRoutingWrite=undefined;
  routingActivation=null;
  pendingActivation=undefined;
 }
 body.setAttribute('aria-busy','true');
 try{
  await loadPipelineCatalog();
  if(!current())return;
  const draftTab=center.querySelector('[data-tab="routing-draft"]');
  if(draftTab)draftTab.hidden=!routingArchive;
  if(!canManageRouting&&!routingArchive){
   currentTab='pipelines';
   center.querySelector('[data-tab="pipelines"]')?.setAttribute('aria-pressed','true');
   center.querySelector('[data-tab="routing"]')?.remove();
  }
  if(currentTab==='routing'){
   const data=await api('/pipeline-routing');
   if(!current())return;
   rules=Array.isArray(data)?data:data.rules||[];
   routingAvailable=data.archived===true;
   routingDestinations=routingAvailable?data.destinations||[]:[];
   rulesDirty=false;
  }
  if(currentTab==='routing-draft'){
   const {draft,destinations,activation}=await api('/pipeline-routing/draft');
   if(!current())return;
   rules=draft.rules;
   routingDraftVersion=draft.version;
   routingDestinations=destinations;
   routingActivation=activation;
   rulesDirty=false;
  }
  renderCenter();
 }catch(error){
  if(current()){report(error.message,true);body.replaceChildren(button('Tentar novamente',refreshCenter));}
 }finally{if(current())body.removeAttribute('aria-busy');}
}
export async function openPipelineCenter(tab='pipelines'){
 if(!can('pipeline.manage'))return;
 if(center?.open){center.focus();return;}
 currentTab=tab==='routing'&&(can('tracking.view')||can('tracking.manage'))?'routing':'pipelines';
 center=dialog('Uma operação, vários caminhos.','Organize suas áreas comerciais e encaminhe cada nova oportunidade para o funil certo.',()=>!rulesDirty||confirm('Descartar as alterações nas regras?'));center.classList.add('pc-center');
 const tabs=make('div',undefined,'pc-tabs');
 const destinations=[['pipelines','Meus funis'],['routing','Regras de entrada'],['routing-draft','Rascunho de distribuição']];
 for(const [id,label] of destinations){
  if(id!=='pipelines'&&!can('tracking.view')&&!can('tracking.manage'))continue;
  const item=button(label,()=>{
   if(rulesDirty&&!confirm('Há regras ainda não salvas. Descartar essas alterações?'))return;
   rulesDirty=false;
   currentTab=id;
   for(const other of tabs.children)other.setAttribute('aria-pressed',String(other===item));
   void refreshCenter();
  },'pc-tab');
  item.dataset.tab=id;
  if(id==='routing-draft')item.hidden=!routingArchive;
  item.setAttribute('aria-pressed',String(currentTab===id));
  tabs.append(item);
 }
 feedback=errorBox();
 body=make('div',undefined,'pc-center-body');
 center.append(tabs,feedback,body);
 center.addEventListener('close',()=>{
  if(center.open)return;
  centerEpoch++;rulesDirty=false;rules=[];routingAvailable=false;routingDestinations=[];
  routingDraftVersion=0;pendingRoutingWrite=undefined;
  routingActivation=null;pendingActivation=undefined;
 });
 center.showModal();
 await refreshCenter();
}
function renderCenter(){
 body.replaceChildren();
 report();
 if(currentTab==='routing'||currentTab==='routing-draft')renderRouting({draft:currentTab==='routing-draft'});
 else renderPipelines();
}
function renderPipelines(){
 const toolbar=make('div',undefined,'pc-list-toolbar'),text=make('div');text.append(make('h3','Funis que acompanham seu negócio'),make('p','B2B, B2C, expansão ou pós-venda. Cada operação tem suas próprias etapas.'));toolbar.append(text);if(canManageCatalog)toolbar.append(button('+ Criar funil',()=>editPipeline(),'pc-button pc-primary'));body.append(toolbar);
 const grid=make('div',undefined,'pc-grid');for(const pipeline of catalog){const card=make('article',undefined,'pc-card');if(/^#[a-f0-9]{6}$/i.test(pipeline.color||''))card.style.setProperty('--pipeline-color',pipeline.color);const heading=make('div',undefined,'pc-card-heading');const glyph=make('span',undefined,'pc-pipeline-symbol');glyph.append(icon('columns'));heading.append(glyph);if(pipeline.isDefault)heading.append(make('span','Funil padrão','pc-badge'));card.append(heading,make('h3',pipeline.name),make('p',pipeline.description||'Um caminho claro para suas oportunidades.','pc-card-description'));
  const metrics=make('div',undefined,'pc-card-metrics');metrics.append(make('span',(pipeline.leadCount??0)+' leads'),make('span',pipeline.stages.length+' etapas'));card.append(metrics);
  const chips=make('div',undefined,'pc-stage-chips');for(const [,name]of pipeline.stages.slice(0,4))chips.append(make('span',name));if(pipeline.stages.length>4)chips.append(make('span','+'+(pipeline.stages.length-4)));card.append(chips);
  const actions=rowActions();if(canManageCatalog)actions.append(button('Editar',()=>editPipeline(pipeline),'pc-text-button'));actions.append(button('Etapas',()=>editStages(pipeline),'pc-text-button'));
  if(canManageCatalog&&!pipeline.isDefault)actions.append(button('Usar como padrão',async event=>{const control=event.currentTarget;control.disabled=true;try{await api('/pipelines/'+encodeURIComponent(pipeline.id),'PATCH',{isDefault:true});await loadPipelineCatalog();changed();renderPipelinesFresh();report('Este funil receberá as entradas que não coincidirem com uma regra.');}catch(error){report(error.message,true);}finally{control.disabled=false;}},'pc-text-button'));
  if(canManageCatalog&&!pipeline.isDefault)actions.append(button('Arquivar',async()=>{if(!confirm('Arquivar '+pipeline.name+'? Transfira os leads deste funil antes de arquivá-lo.'))return;try{await api('/pipelines/'+encodeURIComponent(pipeline.id),'PATCH',{active:false});await loadPipelineCatalog();changed();renderPipelinesFresh();report('Funil arquivado.');}catch(error){report(error.message,true);}},'pc-danger-button'));card.append(actions);grid.append(card);
 }
 body.append(grid,note('As conversas continuam reunidas na caixa de entrada. O funil organiza a jornada comercial de cada lead.'));
}
function renderPipelinesFresh(){body.replaceChildren();renderPipelines();}
function editPipeline(previous){
 const panel=dialog(previous?'Editar funil':'Crie um novo caminho',previous?'Ajuste a identidade deste funil sem alterar o histórico dos leads.':'Escolha um nome e personalize as primeiras etapas da sua operação.');const form=make('form',undefined,'pc-editor-form');const name=textInput(previous?.name||'','Ex.: B2B · Empresas');name.required=true;name.maxLength=80;const description=make('textarea');description.rows=3;description.maxLength=500;description.value=previous?.description||'';description.placeholder='O que é vendido e quem passa por este funil?';const color=make('input');color.type='color';color.value=/^#[a-f0-9]{6}$/i.test(previous?.color||'')?previous.color:'#2463f4';const grid=make('div',undefined,'pc-editor-grid');grid.append(field('Nome do funil *',name),field('Cor de identificação',color));form.append(grid,field('Descrição',description));
 const stageRows=make('div',undefined,'pc-stage-editor');if(!previous){form.append(make('h3','As primeiras etapas'));for(const value of ['Novo lead','Em qualificação','Proposta enviada','Fechado'])stageRows.append(stageEditorRow(null,value,value==='Fechado'?'won':null));form.append(stageRows,button('+ Adicionar etapa',()=>{if(stageRows.children.length<40)stageRows.append(stageEditorRow(null,''));},'pc-text-button'));}
 const feedback=errorBox(),actions=rowActions(),save=make('button',previous?'Salvar alterações':'Criar funil','pc-button pc-primary');save.type='submit';actions.append(button('Cancelar',()=>panel.close()),save);form.append(feedback,actions);panel.append(form);form.onsubmit=async event=>{event.preventDefault();if(!form.reportValidity())return;save.disabled=true;showError(feedback);try{const payload={name:name.value.trim(),description:description.value.trim(),color:color.value};if(!previous)payload.stages=[...stageRows.children].map(row=>({name:row.querySelector('input').value.trim(),outcome:row.querySelector('[data-stage-outcome]').value||null}));await api('/pipelines'+(previous?'/'+encodeURIComponent(previous.id):''),previous?'PATCH':'POST',payload);await loadPipelineCatalog();changed();panel.close();renderPipelinesFresh();report(previous?'Funil atualizado.':'Funil criado. Configure as regras para receber novas oportunidades.');}catch(error){showError(feedback,error.message);}finally{save.disabled=false;}};panel.showModal();name.focus();
}
function stageEditorRow(id,name,outcome){const row=make('div',undefined,'pc-stage-row');row.dataset.stageId=id||'';const number=make('span','⋮⋮','pc-stage-handle'),input=textInput(name,'Nome da etapa');input.required=true;input.maxLength=48;input.setAttribute('aria-label','Nome da etapa');const result=select([['','Em andamento'],['won','Ganho'],['lost','Perdido']],outcome||'');result.dataset.stageOutcome='true';result.setAttribute('aria-label','Resultado da etapa');row.outcomeKnown=outcome!==undefined;row.outcomeInitial=result.value;row.append(number,input,result);for(const [direction,label]of [[-1,'Subir etapa'],[1,'Descer etapa']]){const control=button(direction<0?'↑':'↓',()=>{const neighbour=direction<0?row.previousElementSibling:row.nextElementSibling;if(neighbour){if(direction<0)neighbour.before(row);else neighbour.after(row);control.focus();}},'pc-icon-button');control.setAttribute('aria-label',label);row.append(control);}if(!id){const remove=button('×',()=>row.remove(),'pc-icon-button');remove.setAttribute('aria-label','Remover nova etapa');row.append(remove);}return row;}
function editStages(pipeline){const panel=dialog('Etapas de '+pipeline.name,'Organize a sequência comercial. Etapas com histórico são preservadas.');const form=make('form',undefined,'pc-editor-form'),rows=make('div',undefined,'pc-stage-editor');for(const [id,name]of pipeline.stages)rows.append(stageEditorRow(id,name,pipeline.stageDetails?.find(item=>item.id===id)?.outcome));const add=button('+ Adicionar etapa',()=>{if(rows.children.length<40){const row=stageEditorRow(null,'');rows.append(row);row.querySelector('input').focus();}},'pc-text-button');const feedback=errorBox(),actions=rowActions(),save=make('button','Salvar etapas','pc-button pc-primary');save.type='submit';actions.append(button('Cancelar',()=>panel.close()),save);form.append(rows,add,feedback,actions);panel.append(form);form.onsubmit=async event=>{event.preventDefault();save.disabled=true;try{await api('/pipelines/'+encodeURIComponent(pipeline.id)+'/stages','PUT',{stages:[...rows.children].map(row=>({id:row.dataset.stageId||null,name:row.querySelector('input').value.trim(),...(!row.dataset.stageId||row.outcomeKnown||row.querySelector('[data-stage-outcome]').value!==row.outcomeInitial?{outcome:row.querySelector('[data-stage-outcome]').value||null}:{})}))});await loadPipelineCatalog();changed();panel.close();renderPipelinesFresh();report('Etapas atualizadas.');}catch(error){showError(feedback,error.message);}finally{save.disabled=false;}};panel.showModal();}
const routeFields=[['channel','Canal do lead'],['channelId','Número ou canal de origem'],['emailAccountId','Caixa de e-mail de origem'],['source','Fonte da entrada'],['utm_source','UTM · origem'],['utm_medium','UTM · mídia'],['utm_campaign','UTM · campanha'],['utm_content','UTM · conteúdo'],['utm_term','UTM · termo'],['utm_id','UTM · ID'],['gclid','Google · GCLID'],['gbraid','Google · GBRAID'],['wbraid','Google · WBRAID'],['fbclid','Meta · FBCLID'],['fbc','Meta · FBC'],['fbp','Meta · FBP'],['referrer','Página de referência'],['landing_url','Página de entrada']];
const routeOperators=[['equals','é igual a'],['contains','contém'],['starts_with','começa com'],['exists','está preenchido']];
function renderArchivedRouting(){
 body.append(make('h3','Regras históricas de entrada'),
  note('A distribuição arquivada está pausada. A simulação usa os destinos do catálogo histórico.'));
 if(!routingAvailable){
  body.append(make('p','Nenhum lote de regras foi recuperado para esta empresa.'));
  return;
 }
 if(!rules.length)body.append(make('p','A empresa usava apenas o funil padrão.'));
 const list=make('div',undefined,'pc-rule-list');
 for(const rule of rules){
  const card=make('article',undefined,'pc-rule-card');
  const pipeline=routingDestinations.find(item=>item.id===rule.pipelineId);
  const stage=pipeline?.stages.find(([id])=>id===rule.stageId)?.[1]||rule.stageId;
  card.append(make('h4',rule.name),make('p',rule.enabled?'Ativa na origem':'Desativada na origem'),
   make('p','Destino histórico: '+(pipeline?.name||rule.pipelineId)+' → '+stage));
  const conditions=make('ul');
  for(const condition of rule.conditions){
   const fieldLabel=routeFields.find(([id])=>id===condition.field)?.[1]||condition.field;
   const operator=routeOperators.find(([id])=>id===condition.operator)?.[1]||condition.operator;
   const comparison=[fieldLabel,operator,condition.value].filter(Boolean).join(' ');
   conditions.append(make('li',comparison+(condition.caseSensitive?' (distingue maiúsculas)':'')));
  }
  card.append(conditions);
  list.append(card);
 }
 body.append(list);
 renderRoutingPreview();
}
function activationControls(writable){
 const panel=make('section',undefined,'pc-routing-activation');
 const active=routingActivation.draftVersion!==null;
 const summary=active?'Revisão '+routingActivation.draftVersion+' ativa nas novas entradas.':'Distribuição por regras pausada.';
 panel.append(note(summary));
 if(!writable)return panel;
 const actions=rowActions();
 if(routingDraftVersion!==0&&String(routingDraftVersion)!==String(routingActivation.draftVersion)){
  actions.append(button('Ativar revisão do rascunho',()=>change(routingDraftVersion),'pc-button pc-primary'));
 }
 if(active)actions.append(button('Pausar distribuição',()=>change(null),'pc-button'));
 if(actions.childElementCount)panel.append(actions);
 if(actions.childElementCount)panel.append(make('p','Na Central de leads, importe campos de origem como utm_campaign ou landing_url. Regras por caixa de e-mail ficam na simulação.','pc-muted'));
 return panel;

 async function change(draftVersion){
  if(rulesDirty){report('Salve ou descarte as alterações antes de confirmar a distribuição.',true);return;}
  const prompt=draftVersion===null?'Pausar as regras para as próximas entradas?':'Usar esta revisão nas próximas entradas?';
  if(!confirm(prompt))return;
  const epoch=centerEpoch;
  const current=()=>center?.open&&epoch===centerEpoch&&panel.isConnected;
  const controls=[...body.querySelectorAll('button,input,select')].filter(control=>!control.disabled);
  for(const control of controls)control.disabled=true;
  try{
   const input={version:routingActivation.version,draftVersion};
   const signature=JSON.stringify(input);
   if(pendingActivation?.signature!==signature)pendingActivation={signature,key:crypto.randomUUID()};
   await api('/pipeline-routing/activation','PUT',input,{'Idempotency-Key':pendingActivation.key});
   if(!current())return;
   const latest=await api('/pipeline-routing/draft');
   if(!current())return;
   routingActivation=latest.activation;
   routingDraftVersion=latest.draft.version;
   rules=latest.draft.rules;
   routingDestinations=latest.destinations;
   pendingActivation=undefined;
   renderCenter();
  }catch(error){if(current())report(error.message,true);}
  finally{for(const control of controls)control.disabled=false;}
 }
}
function renderRouting({draft=false}={}){
 if(routingArchive&&!draft){renderArchivedRouting();return;}
 const destinations=draft?routingDestinations:catalog;
 const active=destinations.some(item=>item.active!==false&&item.isDefault);
 const writable=can('pipeline.manage')&&can('tracking.manage')&&(!draft||active);
 const heading=make('div',undefined,'pc-list-toolbar'),copy=make('div');
 copy.append(make('h3',draft?'Preparar distribuição':'Cada origem encontra seu caminho'),
  make('p','A primeira regra ativa que atender a todas as condições define o funil de entrada.'));
 heading.append(copy);
 let addRule;
 if(writable){
  addRule=button('+ Nova regra',()=>{
   ruleRows.append(ruleEditor({id:crypto.randomUUID(),name:'Nova regra',enabled:true,pipelineId:defaultId,
    conditions:[{field:'utm_campaign',operator:'contains',value:''}]}));
   markRulesDirty();
  },'pc-button pc-primary');
  heading.append(addRule);
 }
 body.append(heading, draft
  ? note('Teste o rascunho antes de ativar a revisão para novas entradas.')
  : note('O roteamento vale para novas entradas. Leads já trabalhados ou transferidos manualmente mantêm o funil definido pela equipe.'));
 if(draft&&!active)body.append(note('Provisione um funil padrão ativo para preparar a distribuição.'));
 else if(!writable)body.append(note('Alterações exigem as permissões de configurar funis e gerenciar a captura de leads.'));
 const activePanel=draft&&routingActivation?activationControls(writable):null;
 if(activePanel)body.append(activePanel);

 const form=make('form',undefined,'pc-routing-form'),ruleRows=make('div',undefined,'pc-rule-list');
 ruleRows.id='pipeline-rule-list';
 for(const rule of [...rules].sort((a,b)=>(a.priority||0)-(b.priority||0)))ruleRows.append(ruleEditor(rule));
 if(!rules.length)ruleRows.append(emptyRules());
 form.append(ruleRows);
 const footer=make('div',undefined,'pc-rule-footer');
 const hint=make('p','As entradas sem correspondência usam '+(destinations.find(item=>item.isDefault)?.name||'o funil padrão')+'.','pc-muted');
 const save=make('button',draft?'Salvar rascunho':'Salvar regras de entrada','pc-button pc-primary');
 save.type='submit';
 save.hidden=!writable;
 footer.append(hint,save);
 form.append(footer);
 form.addEventListener('input',markRulesDirty);
 form.addEventListener('change',markRulesDirty);
 if(!writable)for(const control of form.querySelectorAll('input,select,button'))control.disabled=true;
 form.onsubmit=async event=>{
  event.preventDefault();
  if(!writable||save.disabled)return;
  const epoch=centerEpoch;
  const current=()=>center?.open&&epoch===centerEpoch&&form.isConnected;
  const payload=readRuleRows(ruleRows);
  const controls=draft?[addRule,...form.querySelectorAll('input,select,button'),...(activePanel?.querySelectorAll('button')??[])]
   .filter(control=>control&&!control.disabled):[save];
  for(const control of controls)control.disabled=true;
  try{
   if(draft){
    const input={version:routingDraftVersion,rules:payload};
    const signature=JSON.stringify(input);
    if(pendingRoutingWrite?.signature!==signature)pendingRoutingWrite={signature,key:crypto.randomUUID()};
    const result=await api('/pipeline-routing/draft','PUT',input,{'Idempotency-Key':pendingRoutingWrite.key});
    if(!current())return;
    const latest=await api('/pipeline-routing/draft');
    if(!current())return;
    routingDraftVersion=latest.draft.version;
    rules=latest.draft.rules;
    routingDestinations=latest.destinations;
    routingActivation=latest.activation;
    pendingRoutingWrite=undefined;
    rulesDirty=false;
    renderCenter();
    report(String(result.draft.version)===String(routingDraftVersion)
     ? 'Rascunho salvo.' : 'Rascunho salvo. O painel mostra a revisão mais recente.');
   }else{
    await api('/pipeline-routing','PUT',{rules:payload});
    if(!current())return;
    rulesDirty=false;
    rules=payload;
    changed();
    report('Regras salvas. Novas entradas seguirão esta ordem de prioridade.');
   }
  }catch(error){if(current())report(error.message,true);}
  finally{for(const control of controls)control.disabled=false;}
 };
 body.append(form);
 if(!draft||routingDraftVersion!==0)renderRoutingPreview({draft});

 function markRulesDirty(){
  rulesDirty=true;
  ruleRows.querySelector('.pc-rule-empty')?.remove();
  report(draft?'Alterações ainda não salvas.':'Alterações ainda não salvas. Salve para aplicar às próximas entradas.');
 }
 function ruleEditor(rule){const card=make('section',undefined,'pc-rule-card');card.dataset.ruleId=rule.id||crypto.randomUUID();const top=make('div',undefined,'pc-rule-top'),enabled=make('input');enabled.type='checkbox';enabled.checked=rule.enabled!==false;enabled.dataset.ruleEnabled='true';enabled.setAttribute('aria-label','Regra ativa');const name=textInput(rule.name||'','Nome desta regra');name.maxLength=80;name.required=true;name.dataset.ruleName='true';name.setAttribute('aria-label','Nome da regra');top.append(enabled,name);for(const [step,title]of [[-1,'Aumentar prioridade'],[1,'Diminuir prioridade']]){const reorder=button(step<0?'↑':'↓',()=>{const neighbour=step<0?card.previousElementSibling:card.nextElementSibling;if(neighbour){if(step<0)neighbour.before(card);else neighbour.after(card);markRulesDirty();}},'pc-icon-button');reorder.setAttribute('aria-label',title);top.append(reorder);}const remove=button('',()=>{card.remove();markRulesDirty();},'pc-icon-button pc-danger-button');remove.append(icon('x'));remove.setAttribute('aria-label','Remover regra');top.append(remove);card.append(top);
  const conditions=make('div',undefined,'pc-rule-conditions');for(const condition of rule.conditions||[])conditions.append(conditionEditor(condition));const add=button('+ E também',()=>{conditions.append(conditionEditor({field:'utm_source',operator:'equals',value:''}));markRulesDirty();},'pc-text-button');card.append(make('p','QUANDO TODAS AS CONDIÇÕES FOREM ATENDIDAS','pc-eyebrow'),conditions,add);
  const targetEntries=destinations.map(item=>[item.id,item.name]);if(rule.pipelineId&&!destinations.some(item=>item.id===rule.pipelineId))targetEntries.push([rule.pipelineId,'Funil arquivado ou indisponível']);const target=select(targetEntries,rule.pipelineId||defaultId);target.dataset.rulePipeline='true';target.setAttribute('aria-label','Funil de destino');const stage=select([]);stage.dataset.ruleStage='true';stage.setAttribute('aria-label','Etapa de entrada');const syncStage=()=>{const stages=destinations.find(item=>item.id===target.value)?.stages||[];stage.replaceChildren(makeOption('','Primeira etapa do funil'),...stages.map(([id,name])=>makeOption(id,name)));if(target.value===rule.pipelineId&&rule.stageId&&!stages.some(([id])=>id===rule.stageId))stage.append(makeOption(rule.stageId,'Etapa preservada do funil anterior'));};syncStage();stage.value=rule.stageId||'';target.onchange=()=>{syncStage();markRulesDirty();};const destination=make('div',undefined,'pc-rule-destination');destination.append(icon('arrowUp'),field('Encaminhar para',target),field('Na etapa',stage));card.append(destination);return card;
 }
 function conditionEditor(condition){const row=make('div',undefined,'pc-condition-row');row.caseSensitive=condition.caseSensitive===true;const key=select(routeFields,condition.field||'utm_source'),operator=select(routeOperators,condition.operator||'equals'),value=textInput(condition.value||'','Ex.: campanha_b2b');key.dataset.conditionField='true';operator.dataset.conditionOperator='true';value.dataset.conditionValue='true';key.setAttribute('aria-label','Campo da condição');operator.setAttribute('aria-label','Comparação');value.setAttribute('aria-label','Valor da condição');const sync=()=>{value.hidden=operator.value==='exists';value.required=operator.value!=='exists';};operator.onchange=sync;const examples={channel:'whatsapp, email ou demo',channelId:'ID do número de WhatsApp',emailAccountId:'ID da caixa de e-mail',source:'Ex.: email, capture ou webhook',utm_source:'Ex.: google, meta ou linkedin',utm_medium:'Ex.: cpc',utm_campaign:'Ex.: campanha_b2b',utm_content:'Ex.: anuncio_video_01',utm_term:'Ex.: software para empresas',utm_id:'ID da campanha',referrer:'Ex.: parceiro.com',landing_url:'Ex.: seusite.com/empresas'};const syncHint=()=>{value.placeholder=examples[key.value]||'Valor da condição';};key.onchange=syncHint;sync();syncHint();const remove=button('×',()=>{row.remove();markRulesDirty();},'pc-icon-button');remove.setAttribute('aria-label','Remover condição');row.append(key,operator,value,remove);return row;}
}
function makeOption(id,name){const option=make('option',name);option.value=id;return option;}
function emptyRules(){const node=make('div',undefined,'pc-rule-empty');node.append(icon('workflow'),make('h4','Comece pela origem das suas oportunidades'),make('p','Ex.: anúncios com utm_campaign contendo “b2b” entram em Empresas. Outras campanhas podem seguir para Consumidores.'));return node;}
function readRuleRows(rows){return [...rows.querySelectorAll('.pc-rule-card')].map((card,index)=>({id:card.dataset.ruleId,name:card.querySelector('[data-rule-name]').value.trim(),enabled:card.querySelector('[data-rule-enabled]').checked,priority:index+1,pipelineId:card.querySelector('[data-rule-pipeline]').value,stageId:card.querySelector('[data-rule-stage]').value||null,conditions:[...card.querySelectorAll('.pc-condition-row')].map(row=>({field:row.querySelector('[data-condition-field]').value,...(row.caseSensitive?{caseSensitive:true}:{}),operator:row.querySelector('[data-condition-operator]').value,...(row.querySelector('[data-condition-operator]').value!=='exists'&&{value:row.querySelector('[data-condition-value]').value.trim()})}))}));}
function renderRoutingPreview({draft=false}={}){
 const details=make('details',undefined,'pc-preview');
 details.append(make('summary','Simular uma nova entrada'));
 const form=make('form',undefined,'pc-preview-form');
 const channel=select([['whatsapp','WhatsApp'],['email','E-mail'],['demo','Teste']],'whatsapp');
 channel.setAttribute('aria-label','Canal');
 const source=textInput('','Ex.: capture, email, webhook');
 const controls=Object.fromEntries(routeFields.filter(([key])=>!['channel','source'].includes(key)).map(([key])=>[key,textInput('')]));
 const grid=make('div',undefined,'pc-preview-grid');
 grid.append(field('Canal',channel),field('Fonte da entrada',source),field('utm_source',controls.utm_source),
  field('utm_medium',controls.utm_medium),field('utm_campaign',controls.utm_campaign));
 const advanced=make('details',undefined,'pc-preview-advanced');
 const extra=make('div',undefined,'pc-preview-grid');
 for(const [key,label]of routeFields){
  if(controls[key]&&!['utm_source','utm_medium','utm_campaign'].includes(key))extra.append(field(label,controls[key]));
 }
 advanced.append(make('summary','Outros parâmetros de origem'),extra);
 const feedback=make('p',undefined,'pc-preview-result');
 feedback.hidden=true;
 feedback.setAttribute('role','status');
 const submit=make('button',draft?'Simular rascunho':routingArchive?'Simular regras históricas':'Simular regras salvas','pc-button');
 submit.type='submit';
 form.append(make('p','A simulação não cria nem movimenta leads.','pc-muted'),grid,advanced,submit,feedback);
 const destinations=routingArchive?routingDestinations:catalog;
 form.onsubmit=async event=>{
  event.preventDefault();
  const previewEpoch=centerEpoch;
  const viewedVersion=routingDraftVersion;
  const current=()=>previewEpoch===centerEpoch&&center?.open&&feedback.isConnected;
  submit.disabled=true;
  try{
   const values=Object.fromEntries(Object.entries(controls).map(([key,input])=>[key,input.value.trim()]).filter(([,value])=>value));
   const {channelId,emailAccountId,...traffic}=values;
   const endpoint=draft?'/pipeline-routing/draft/preview':'/pipeline-routing/preview';
   const result=await api(endpoint,'POST',{channel:channel.value,source:source.value.trim(),channelId,emailAccountId,traffic});
   if(!current())return;
   if(draft&&String(result.version)!==String(viewedVersion)){
    throw new Error('O rascunho mudou. Reabra-o para simular a revisão atual.');
   }
   const value=result.result||result;
   const pipeline=destinations.find(item=>item.id===value.pipelineId);
   const stage=pipeline?.stages.find(([id])=>id===value.stageId);
   const pipelineName=result.destination?.pipeline||pipeline?.name||value.pipelineId;
   const stageName=result.destination?.stage||stage?.[1];
   feedback.textContent='Destino: '+pipelineName+(stageName?' → '+stageName:'')
    +(value.ruleId?' · Regra correspondente encontrada.':' · Sem correspondência; usando o funil padrão.');
   feedback.dataset.error='false';
   feedback.hidden=false;
  }catch(error){
   if(current()){feedback.textContent=error.message;feedback.dataset.error='true';feedback.hidden=false;}
  }finally{submit.disabled=false;}
 };
 details.append(form);
 body.append(details);
}
window.openPipelineCenter=openPipelineCenter;
for(const event of ['crm:permissions-invalidated','crm:permissions-changed']){
 document.addEventListener(event,()=>{
  if(routingArchive&&center?.open)center.close();
 });
}
