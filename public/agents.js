import { icon } from './icons.js';

const $ = id => document.getElementById(id);
const make = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const action = (label, fn, cls = '') => {
  const node = make('button', label, cls); node.type = 'button'; node.onclick = fn; return node;
};
const pictogram = (name, cls='') => { const node=make('span',undefined,cls);node.append(icon(name));return node; };
const clone = value => structuredClone(value);
const providerNames = { openai:'OpenAI', claude:'Anthropic', gemini:'Google Gemini' };
const providerMarks = { openai:'O', claude:'A', gemini:'G' };
const allowedExtensions = /\.(pdf|docx|txt|md|csv|json|html?|jpe?g|png)$/i;
const maxFileBytes = 8 * 1024 * 1024;
const defaultHandoffMessage='Vou encaminhar seu atendimento para uma pessoa da nossa equipe, que dará continuidade à conversa por aqui.';
const hasAccess=permission=>Boolean(window.crmAccess?.can(permission)??window.crmSessionUser?.()?.permissions?.includes(permission));
const canManageActions=()=>hasAccess('ai.manage')&&hasAccess('integrations.manage');
let agents=[], providers=[], quickReplies=[], currentId='', draft, dirty=false, currentTab='identity';
let root, form, rail, content, side, state, save, editorHeading, fileList, providerDialog, providerChoice;
let draftBaseline='', editorEpoch=0, opening=0, saveBusy=false, uploadsBusy=false,createBusy=false;
let previousSection='';
let knowledge=[], agentActions=[], actionTemplates=[], actionDialog, actionsLoadError='';
const transcriptByAgent=new Map();
const testSessions=new Map(),testingAgents=new Set();
function testStorageKey(id){const user=window.crmAccess?.user?.()||window.crmSessionUser?.()||{};return 'follow-agent-test:'+String(user.workspaceId||'default')+':'+String(user.id||'')+':'+id;}
function storedTestId(id){try{return sessionStorage.getItem(testStorageKey(id))||null;}catch{return null;}}
function applyTestSession(id,session){
  testSessions.set(id,session);
  try{sessionStorage.setItem(testStorageKey(id),session.id);}catch{}
  transcriptByAgent.set(id,session.history.map(row=>({role:row.role==='user'?'user':'agent',name:agents.find(agent=>agent.id===id)?.name||'Agente',text:row.text,attachment:row.attachment||null,actions:row.actions||[],meta:row.role==='assistant'?[providerNames[row.provider]||row.provider,row.model,'Memória completa deste atendimento',row.attachment?'Envio simulado':''].filter(Boolean).join(' · '):''})));
  if(id===currentId){renderTranscript();const input=$('agent-test-input'),send=$('agent-test-send');if(input)input.disabled=session.closed;if(send)send.disabled=session.closed;}
}
async function restoreAgentTest(id){
  const sessionId=storedTestId(id);if(!sessionId)return;
  try{const result=await api('/ai/agents/'+encodeURIComponent(id)+'/test?sessionId='+encodeURIComponent(sessionId));applyTestSession(id,result.testSession);}
  catch(error){if([403,404].includes(error.status)){try{sessionStorage.removeItem(testStorageKey(id));}catch{}}}
}
async function resetAgentTest(){
 const id=currentId;if(testingAgents.has(id))return;
 const sessionId=testSessions.get(id)?.id||storedTestId(id);
 try{if(sessionId)await api('/ai/agents/'+encodeURIComponent(id)+'/test?sessionId='+encodeURIComponent(sessionId),'DELETE');testSessions.delete(id);transcriptByAgent.delete(id);try{sessionStorage.removeItem(testStorageKey(id));}catch{}renderTranscript();$('agent-test-input').disabled=false;$('agent-test-send').disabled=false;$('agent-test-input').focus();showMessage('Novo atendimento iniciado. A memória anterior foi encerrada.');}catch(error){showMessage(error.message,true);}
}

async function api(path, method='GET', body) {
  const response=await fetch('/api'+path,{method,credentials:'same-origin',...(body!==undefined?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
  let result;
  try{result=await response.json();}catch{throw new Error('O servidor não retornou uma resposta válida. Tente novamente.');}
  if(response.status===401&&result.code==='authentication_required'){location.assign('/login');throw new Error('Entre novamente para continuar.');}
  if(!response.ok){const error=new Error(result.error||'Não foi possível concluir esta ação.');error.status=response.status;error.code=result.code;throw error;}
  return result;
}
function showMessage(message='',error=false){
  if(!root)return;
  const box=$('agents-feedback');box.hidden=!message;box.textContent=message;box.classList.toggle('is-error',error);
}
function formattedDate(value){return value?new Date(value).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'}):'Ainda não validado';}
function formatSize(value){return value<1024?`${value} B`:value<1048576?`${Math.ceil(value/1024)} KB`:`${(value/1048576).toFixed(1)} MB`;}
function statusFor(provider){
  if(!provider?.configured)return {label:'Não conectado',className:'is-disconnected'};
  if(provider.validationStatus==='valid')return {label:'Conexão validada',className:'is-valid'};
  if(provider.validationStatus==='error')return {label:'Precisa de atenção',className:'is-error'};
  return {label:'Aguardando teste',className:'is-pending'};
}
function setDirty(value=true){dirty=value;updateSaveState();}
function updateSaveState(){
  if(!state)return;
  state.textContent=saveBusy?'Salvando alterações…':dirty?'Alterações ainda não salvas':'Todas as alterações salvas';
  state.dataset.dirty=String(dirty);
  save.disabled=saveBusy||!draft||!dirty;
  save.textContent=saveBusy?'Salvando…':'Salvar agente';
  $('agent-test-send')?.replaceChildren(document.createTextNode(dirty?'Salvar e testar':'Enviar teste'));
}
function field(labelText,input,help){
  const label=make('label',undefined,'agent-field');label.append(make('span',labelText),input);
  if(help)label.append(make('small',help,'agent-field-help'));return label;
}
function textControl(id,value,{textarea=false,placeholder='',maxLength=4000,rows=4}={}){
  const input=make(textarea?'textarea':'input');input.id=id;input.value=value||'';input.maxLength=maxLength;input.placeholder=placeholder;
  if(textarea)input.rows=rows;else input.type='text';return input;
}
function panelIntro(title,description,iconName='sparkles'){
  const header=make('div',undefined,'agent-panel-intro');header.append(pictogram(iconName,'agent-panel-symbol'),make('div'));
  header.lastChild.append(make('h3',title),make('p',description));return header;
}
function normalAgent(value){
  return {...value,training:{identity:'',knowledge:'',rules:'',transfer:'',success:'',loss:'',...value.training},attachmentIds:value.attachmentIds||[],description:value.description||'',instructions:value.instructions||'',responseDelaySeconds:value.responseDelaySeconds??8,handoffMessage:value.handoffMessage||defaultHandoffMessage,actionIds:value.actionIds||[]};
}
function payload(){
  const val=id=>$(id)?.value??'';
  return {
    name:val('agent-name').trim(),description:val('agent-description').trim(),provider:val('agent-provider'),model:val('agent-model'),
    instructions:val('agent-instructions'),training:{identity:val('agent-identity'),knowledge:val('agent-knowledge'),rules:val('agent-rules'),transfer:val('agent-transfer'),success:val('agent-success'),loss:val('agent-loss')},
    attachmentIds:[...form.querySelectorAll('[data-send-attachment]:checked')].map(input=>Number(input.value)),
    responseDelaySeconds:val('agent-response-delay')===''?NaN:Number(val('agent-response-delay')),handoffMessage:val('agent-handoff-message').trim(),actionIds:[...form.querySelectorAll('[data-agent-action]:checked')].map(input=>input.value),
    enabled:$('agent-enabled').checked,isDefault:$('agent-default').checked
  };
}
function readDraft(){
  if(!draft||!form)return;
  Object.assign(draft,payload());setDirty(JSON.stringify(payload())!==draftBaseline);updateReadiness();updateTimingPreview();
}
function bindFieldEvents(){
  form.oninput=readDraft;
  form.onchange=readDraft;
}
function init(){
  if(root)return;
  root=$('agents-workspace')||make('section');root.id='agents-workspace';root.classList.add('agents-workspace');root.hidden=true;root.setAttribute('aria-labelledby','agents-title');
  if(!root.parentElement)document.querySelector('.workspace').append(root);
  const header=make('div',undefined,'agents-page-header');
  const title=make('div');title.append(make('p','INTELIGÊNCIA PARA CADA ETAPA','eyebrow'),make('h1','Seus agentes de IA','agents-title'),make('p','Especialistas com o contexto certo, conectados ao seu atendimento.','agents-page-subtitle'));title.querySelector('h1').id='agents-title';
  const actions=make('div',undefined,'agents-header-actions');
  const connection=action('Conexões de IA',()=>openConnections(), 'agents-secondary');connection.prepend(pictogram('plug'));
  const create=action('Novo agente',()=>createAgent(),'primary');const plus=make('span','+','agent-plus');plus.setAttribute('aria-hidden','true');create.prepend(plus);
  actions.append(connection,create);header.append(title,actions);
  const feedback=make('p',undefined,'agents-feedback');feedback.id='agents-feedback';feedback.hidden=true;feedback.setAttribute('role','status');
  const overview=make('div',undefined,'agents-overview');overview.id='agents-overview';
  const layout=make('div',undefined,'agents-layout');rail=make('aside',undefined,'agents-rail');rail.setAttribute('aria-label','Lista de agentes');content=make('div',undefined,'agents-editor');content.id='agents-editor';layout.append(rail,content);
  root.append(header,feedback,overview,layout);
  buildProviderDialog();
  $('quick-dialog')?.addEventListener('close',async()=>{try{const saved=await api('/quick-replies');quickReplies=Array.isArray(saved)?saved:saved.replies;if(draft&&!root.hidden){renderSavedPermissions();refreshSavedSourceChoices();}}catch{}});
}
function renderOverview(){
  const box=$('agents-overview');box.replaceChildren();
  for(const [label,value,helper,name] of [
    ['Agentes criados',agents.length,'Conhecimento por especialidade','users'],
    ['Agentes ativos',agents.filter(agent=>agent.enabled).length,'Disponíveis para os seus fluxos','bolt'],
    ['Provedores conectados',providers.filter(provider=>provider.configured&&provider.validationStatus==='valid').length,'Credenciais testadas nesta instalação','plug']
  ]){
    const item=make('div',undefined,'agents-stat');item.append(pictogram(name,'agents-stat-icon'),make('div'));item.lastChild.append(make('small',label),make('strong',String(value)),make('span',helper));box.append(item);
  }
}
function renderRail(){
  rail.replaceChildren();const heading=make('div',undefined,'agents-rail-heading');heading.append(make('strong','Seu time de especialistas'),make('span',String(agents.length),'agents-count'));rail.append(heading);
  const list=make('div',undefined,'agents-list');
  if(!agents.length){const empty=make('div',undefined,'agents-rail-empty');empty.append(pictogram('users'),make('p','Crie seu primeiro agente para começar.'));list.append(empty);}
  for(const agent of agents){
    const card=action('',()=>selectAgent(agent.id),'agent-list-card');card.setAttribute('aria-pressed',String(agent.id===currentId));
    const avatar=pictogram('sparkles','agent-list-avatar');const text=make('span',undefined,'agent-list-text');text.append(make('strong',agent.name),make('small',agent.description||providerNames[agent.provider]||'Assistente virtual'));
    const status=make('span',agent.enabled?'Ativo':'Rascunho','agent-list-status');status.dataset.active=String(Boolean(agent.enabled));
    card.append(avatar,text,status);if(agent.isDefault)text.append(make('span','Padrão do atendimento','agent-default-badge'));list.append(card);
  }
  const add=action('+ Criar outro agente',()=>createAgent(),'agent-add-inline');list.append(add);rail.append(list);
  const note=make('div',undefined,'agents-rail-note');note.append(pictogram('workflow'),make('strong','Um agente para cada momento'),make('p','Escolha agentes diferentes nos blocos de IA dos seus fluxos. O agente padrão atende fora dos fluxos quando estiver ativo.'));rail.append(note);
}
function renderEmpty(){
  content.replaceChildren();const box=make('div',undefined,'agent-empty-studio');
  box.append(pictogram('sparkles','agent-empty-symbol'),make('p','SEU NEGÓCIO, COM MAIS CONTEXTO','eyebrow'),make('h2','Conhecimento que conversa.'),make('p','Crie agentes para vendas, suporte ou qualificação. Dê a cada um seu próprio papel, modelo e fontes de conhecimento.'));
  box.append(action('Criar meu primeiro agente',()=>createAgent(),'primary'));
  const steps=make('div',undefined,'agent-empty-steps');for(const [number,text]of[['01','Conecte seu provedor'],['02','Adicione o conhecimento'],['03','Teste antes de ativar']]){const row=make('span');row.append(make('b',number),document.createTextNode(text));steps.append(row);}box.append(steps);content.append(box);
}
async function createAgent(){
  if(createBusy)return;
  if(dirty&&!confirm('Há alterações ainda não salvas. Deseja descartá-las para criar outro agente?'))return;
  createBusy=true;
  try{
    showMessage();const agent=await api('/ai/agents','POST',{name:agents.length?'Novo agente':'Meu primeiro agente',description:'',provider:'openai',model:'',instructions:'',training:{identity:'',knowledge:'',rules:'',transfer:''},attachmentIds:[],responseDelaySeconds:8,handoffMessage:defaultHandoffMessage,actionIds:[],enabled:false,isDefault:agents.length===0});
    agents.push(agent);currentId=agent.id;currentTab='identity';dirty=false;renderOverview();renderRail();await loadAgent(agent.id);$('agent-name')?.focus();$('agent-name')?.select();
  }catch(error){showMessage(error.message,true);}finally{createBusy=false;}
}
async function selectAgent(id){
  if(id===currentId)return;
  if(dirty&&!confirm('Há alterações ainda não salvas. Deseja descartá-las e abrir outro agente?'))return;
  currentId=id;dirty=false;currentTab='identity';renderRail();await loadAgent(id);
}
async function loadAgent(id){
  const epoch=++editorEpoch;content.setAttribute('aria-busy','true');
  try{
    const [agent,files]=await Promise.all([api('/ai/agents/'+encodeURIComponent(id)),api('/ai/agents/'+encodeURIComponent(id)+'/knowledge')]);
    if(epoch!==editorEpoch)return;draft=normalAgent(agent);knowledge=files;renderEditor();await restoreAgentTest(id);
  }catch(error){if(epoch===editorEpoch){showMessage(error.message,true);renderEmpty();}}
  finally{if(epoch===editorEpoch)content.removeAttribute('aria-busy');}
}
function makeTab(name,id,index){
  const button=action('',()=>changeTab(id),'agent-editor-tab');button.id='agent-tab-'+id;button.setAttribute('aria-pressed',String(currentTab===id));button.setAttribute('aria-controls','agent-panel-'+id);button.append(make('span',String(index+1).padStart(2,'0')),make('strong',name));return button;
}
function changeTab(id){
  currentTab=id;for(const tab of form.querySelectorAll('.agent-editor-tab'))tab.setAttribute('aria-pressed',String(tab.id==='agent-tab-'+id));for(const panel of form.querySelectorAll('.agent-editor-panel'))panel.hidden=panel.id!=='agent-panel-'+id;
  if(id==='test')$('agent-test-input')?.focus();
}
function renderEditor(){
  content.replaceChildren();
  const heading=make('div',undefined,'agent-editor-heading');editorHeading=make('div');editorHeading.append(pictogram('sparkles','agent-editor-avatar'),make('div'));editorHeading.lastChild.append(make('p','AGENTE DE ATENDIMENTO','eyebrow'),make('h2',draft.name));
  const tools=make('div',undefined,'agent-editor-tools');const duplicate=action('Duplicar',duplicateAgent,'agents-quiet');duplicate.title='Criar uma cópia deste agente';const remove=action('Excluir',deleteAgent,'agent-delete');remove.setAttribute('aria-label','Excluir agente '+draft.name);tools.append(duplicate,remove);heading.append(editorHeading,tools);content.append(heading);
  form=make('form',undefined,'agent-config-form');form.id='agent-config-form';form.onsubmit=event=>{event.preventDefault();saveAgent();};
  const tabs=make('div',undefined,'agent-editor-tabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label','Configuração do agente');
  [['Identidade','identity'],['Conhecimento','knowledge'],['Comportamento','behavior'],['Envios','attachments'],['Ações','actions'],['Teste','test']].forEach(([name,id],index)=>tabs.append(makeTab(name,id,index)));
  const body=make('div',undefined,'agent-editor-body');const panels=make('div',undefined,'agent-editor-panels');
  for(const id of ['identity','knowledge','behavior','attachments','actions','test']){const panel=make('section',undefined,'agent-editor-panel');panel.id='agent-panel-'+id;panel.setAttribute('aria-labelledby','agent-tab-'+id);panel.hidden=id!==currentTab;panels.append(panel);}
  const identity=panels.children[0];identity.append(panelIntro('Dê um papel claro ao seu agente','Defina sua especialidade e o jeito de conversar com seus clientes.'));
  const two=make('div',undefined,'agent-two-fields');two.append(field('Nome do agente',textControl('agent-name',draft.name,{maxLength:80,placeholder:'Ex.: Sofia · Consultora de vendas'})),field('Especialidade',textControl('agent-description',draft.description,{maxLength:180,placeholder:'Ex.: Qualificação de novos leads'})));two.querySelector('input').required=true;
  identity.append(two,field('Quem é este agente e como deve conversar?',textControl('agent-identity',draft.training.identity,{textarea:true,rows:6,maxLength:4000,placeholder:'Você é a consultora comercial da nossa empresa. Converse de forma próxima e objetiva. Faça uma pergunta por vez.'})),field('Instruções adicionais',textControl('agent-instructions',draft.instructions,{textarea:true,rows:4,maxLength:16000,placeholder:'Inclua orientações específicas, exemplos de boas respostas ou mantenha aqui as instruções que você já utiliza.'})));
  const counter=make('p',undefined,'agent-character-count');counter.id='agent-character-count';identity.append(counter);
  buildKnowledgePanel(panels.children[1]);
  const behavior=panels.children[2];behavior.append(panelIntro('Você define os limites','Deixe claro o que o agente pode fazer e quando deve chamar uma pessoa.','shield'),field('Regras do atendimento',textControl('agent-rules',draft.training.rules,{textarea:true,rows:6,placeholder:'Informe horários, condições, políticas e o que a IA nunca deve prometer.'})),field('Quando transferir para a equipe?',textControl('agent-transfer',draft.training.transfer,{textarea:true,rows:5,placeholder:'Ex.: ao receber uma reclamação, quando o cliente solicitar ou quando não houver informação suficiente.'})));
  const completion=make('section',undefined,'agent-conversation-setting');completion.append(make('h4','Quando este atendimento termina?'),make('p','Dentro de uma automação, a IA mantém a conversa neste bloco. Ela só libera o próximo passo após cumprir uma condição de sucesso ou perda, ou transfere quando o cliente pede uma pessoa.','agent-inline-note'),field('Condição de sucesso',textControl('agent-success',draft.training.success,{textarea:true,rows:4,maxLength:4000,placeholder:'Ex.: o cliente escolheu o serviço, confirmou os dados e aceitou receber uma proposta.'}),'Descreva o resultado verificável que encerra o trabalho deste agente. Uma resposta comum não encerra o atendimento.'),field('Condição de perda',textControl('agent-loss',draft.training.loss,{textarea:true,rows:4,maxLength:4000,placeholder:'Ex.: o cliente informou claramente que não tem interesse ou não atende aos critérios comerciais.'}),'Deixe vazio se este agente não deve concluir por perda. Pedidos de atendimento humano continuam transferindo para a equipe.'));behavior.append(completion);
  buildConversationBehavior(behavior);
  const flags=make('div',undefined,'agent-behavior-flags');
  for(const [id,title,help,checked]of[['agent-enabled','Disponibilizar este agente','Permite que este agente responda nos fluxos e, se for o padrão, fora deles.',draft.enabled],['agent-default','Usar como agente padrão','Atende fora dos fluxos quando não houver uma automação em andamento.',draft.isDefault]]){
    const label=make('label',undefined,'agent-switch-row'),input=make('input');input.type='checkbox';input.id=id;input.checked=Boolean(checked);const copy=make('span');copy.append(make('strong',title),make('small',help));label.append(input,copy);flags.append(label);
  }
  behavior.append(flags,make('p','As regras orientam o modelo. Revise respostas reais e mantenha um caminho claro para atendimento humano.','agent-inline-note'));
  const attachments=panels.children[3];attachments.append(panelIntro('Materiais que o agente pode enviar','Autorize arquivos de mensagens salvas para compartilhar com o cliente. Essas permissões são separadas das fontes de conhecimento.','bookmark'));
  const permissions=make('div',undefined,'agent-send-permissions');permissions.id='agent-send-permissions';attachments.append(permissions,action('Gerenciar mensagens salvas',()=> $('quick-menu')?.click(),'agents-secondary'));
  buildActionsPanel(panels.children[4]);
  buildTestPanel(panels.children[5]);
  side=make('aside',undefined,'agent-model-card');buildModelSidebar();body.append(panels,side);form.append(tabs,body);
  const footer=make('div',undefined,'agent-editor-footer');state=make('span',undefined,'agent-save-state');state.setAttribute('role','status');save=make('button','Salvar agente','primary');save.type='submit';footer.append(state,save);form.append(footer);content.append(form);
  renderSavedPermissions();renderActionChoices();bindFieldEvents();populateModels(draft.model);renderTranscript();draftBaseline=JSON.stringify(payload());setDirty(false);updateReadiness();renderKnowledgeFiles();updateTimingPreview();
}
function buildConversationBehavior(panel){
  const timing=make('section',undefined,'agent-conversation-setting');
  timing.append(make('h4','O ritmo da conversa'),make('p','Dê espaço para a pessoa terminar de escrever. O agente reúne as mensagens e responde com o contexto completo.','agent-setting-description'));
  const row=make('div',undefined,'agent-delay-row'),delay=make('input');delay.type='number';delay.id='agent-response-delay';delay.min='0';delay.max='120';delay.step='1';delay.required=true;delay.value=String(draft.responseDelaySeconds);delay.setAttribute('aria-describedby','agent-delay-help');
  const control=field('Esperar antes de responder',delay);const unit=make('span','segundos','agent-delay-unit');row.append(control,unit);
  const help=make('p','Contados a partir da última mensagem do cliente. Cada nova mensagem reinicia a espera. Use 0 para responder sem espera; a geração da IA pode acrescentar alguns segundos.','agent-field-help');help.id='agent-delay-help';
  const preview=make('div',undefined,'agent-timing-preview');preview.id='agent-timing-preview';preview.setAttribute('aria-live','polite');timing.append(row,help,preview);panel.append(timing);
  const handoff=make('section',undefined,'agent-conversation-setting agent-handoff-setting');const heading=make('div',undefined,'agent-setting-heading');heading.append(make('h4','A transferência também é uma conversa'),pictogram('users'));
  const notice=textControl('agent-handoff-message',draft.handoffMessage,{textarea:true,rows:4,maxLength:1000});notice.required=true;
  const reset=action('Restaurar aviso padrão',()=>{notice.value=defaultHandoffMessage;readDraft();},'agents-quiet');reset.dataset.permission='ai.manage';
  handoff.append(heading,field('Aviso antes do atendimento humano',notice,'O CRM envia este aviso antes de encerrar o agente e passar o atendimento para a equipe. O texto não depende da resposta gerada pelo modelo.'),reset);panel.append(handoff);
}
function updateTimingPreview(){
  const preview=$('agent-timing-preview'),input=$('agent-response-delay');if(!preview||!input)return;
  const seconds=Number(input.value);preview.replaceChildren();
  for(const [number,title,text]of [['01','Cliente envia mensagens','“Olá” · “Quero conhecer” · “Os planos”'],['02',Number.isFinite(seconds)&&seconds>0?`${seconds} s de pausa`:'Sem espera adicional',seconds>0?'A espera recomeça a cada mensagem.':'Cada entrada pode gerar uma resposta.'],['03','Uma resposta com contexto','A IA considera a sequência recebida.']]){const step=make('div',undefined,'agent-timing-step');step.append(make('span',number),make('strong',title),make('small',text));preview.append(step);}
}
async function loadActions(){
  try{const raw=await api('/ai/actions');agentActions=Array.isArray(raw)?raw:raw.actions||[];actionsLoadError='';}
  catch(error){agentActions=[];actionsLoadError=error.message;}
}
function buildActionsPanel(panel){
  panel.append(panelIntro('Um agente que também resolve','Conecte ações para consultar informações e realizar tarefas nos sistemas que sua empresa usa.','plug'));
  const guide=make('div',undefined,'agent-actions-guide');guide.append(pictogram('workflow'),make('div'));guide.lastChild.append(make('strong','Sua agenda, sua ferramenta'),make('p','Use a API da sua agenda ou um webhook de Make, n8n ou outro conector. O agente recebe o retorno da ferramenta antes de continuar a conversa. A conexão e as credenciais precisam ser configuradas.'));panel.append(guide);
  const toolbar=make('div',undefined,'agent-actions-toolbar');const copy=make('div');copy.append(make('h4','Ações autorizadas para este agente'),make('p','Selecione somente o que este especialista pode executar.','agent-setting-description'));toolbar.append(copy);
  const create=action('Nova ação',()=>openActionEditor(),'agents-secondary');create.id='agent-new-action';create.dataset.permission='ai.manage integrations.manage';create.prepend(pictogram('plug'));toolbar.append(create);panel.append(toolbar);
  const choices=make('div',undefined,'agent-action-choices');choices.id='agent-action-choices';panel.append(choices);
  const promise=make('p','Mantenha a confirmação do cliente para agendamentos. O agente só anuncia uma operação concluída quando a integração devolve uma confirmação válida.','agent-action-safety');promise.prepend(pictogram('shield'));panel.append(promise);
  renderActionChoices();
}
function renderActionChoices(){
  const target=$('agent-action-choices');if(!target||!draft)return;
  const selected=new Set(draft.actionIds||[]);target.replaceChildren();
  if(actionsLoadError){const error=make('div',undefined,'agent-actions-empty');error.append(make('strong','Não foi possível carregar as ações'),make('p',actionsLoadError),action('Tentar novamente',async()=>{await loadActions();renderActionChoices();},'agents-secondary'));target.append(error);}
  if(!agentActions.length&&!actionsLoadError){const empty=make('div',undefined,'agent-actions-empty');empty.append(pictogram('plug'),make('strong','Transforme uma boa conversa em uma tarefa concluída'),make('p','Comece consultando horários disponíveis, agendando uma reunião ou conectando uma ação da sua operação.'));
    const templates=make('div',undefined,'agent-action-template-choices');for(const [key,title,detail]of [['availability','Consultar horários','Ler a disponibilidade de uma agenda.'],['book_meeting','Agendar reunião','Criar um compromisso após a confirmação.'],['custom','Outra ação','Consultar ou alterar outro sistema.']]){const button=action('',()=>openActionEditor(undefined,key),'agent-action-template');button.dataset.permission='ai.manage integrations.manage';button.append(make('strong',title),make('small',detail));templates.append(button);}empty.append(templates);target.append(empty);}
  const known=new Set(agentActions.map(item=>item.id));
  for(const value of [...agentActions,...[...selected].filter(id=>!known.has(id)).map(id=>({id,title:'Ação indisponível',description:'Esta ação foi removida ou seu acesso foi alterado. Desmarque para retirar a autorização.',enabled:false,missing:true}))]){
    const card=make('article',undefined,'agent-action-card');card.dataset.enabled=String(value.enabled!==false);
    const label=make('label',undefined,'agent-action-selection'),checkbox=make('input');checkbox.type='checkbox';checkbox.value=value.id;checkbox.checked=selected.has(value.id);checkbox.dataset.agentAction='true';checkbox.dataset.permission='ai.manage integrations.manage';checkbox.dataset.permissionMode='disable';checkbox.disabled=!canManageActions();
    const copy=make('span',undefined,'agent-action-card-copy');copy.append(make('strong',value.title||value.name||'Ação'),make('small',value.description||'Ação conectada a uma ferramenta externa.'));
    const tags=make('span',undefined,'agent-action-tags');tags.append(make('span',value.effect==='write'?'Altera dados':'Consulta','agent-action-kind'));if(value.requireConfirmation&&value.effect==='write')tags.append(make('span','Pede confirmação'));if(value.enabled===false)tags.append(make('span',value.missing?'Indisponível':'Pausada'));copy.append(tags);label.append(checkbox,pictogram(value.effect==='write'?'bolt':'search'),copy);card.append(label);
    if(!value.missing&&canManageActions()){const edit=action('Configurar',()=>value.nativeKind?window.openCalendarAiActions?.({actionId:value.id}):openActionEditor(value),'agents-quiet');edit.dataset.actionEdit=value.id;edit.dataset.permission='ai.manage integrations.manage';card.append(edit);}target.append(card);
  }
  if(!canManageActions())target.append(make('p','As ações podem ser consultadas. Alterar a conexão ou as autorizações deste agente exige as permissões Gerenciar agentes de IA e Gerenciar integrações.','agent-inline-note'));
}
const defaultActionTemplates={
  availability:{name:'consultar_horarios',title:'Consultar horários',description:'Consulta os horários disponíveis na agenda antes de oferecer opções ao cliente.',method:'GET',effect:'read',requireConfirmation:false,fields:[{name:'date',label:'Data desejada',type:'string',required:true,description:'Data no formato AAAA-MM-DD.'},{name:'timezone',label:'Fuso horário',type:'string',required:true,description:'Fuso IANA; por exemplo America/Sao_Paulo.'}],bodyTemplate:'',responsePath:'',successPath:'',referencePath:''},
  book_meeting:{name:'agendar_reuniao',title:'Agendar reunião',description:'Agenda uma reunião somente após a confirmação explícita do cliente sobre data, horário e participantes.',method:'POST',effect:'write',requireConfirmation:true,fields:[{name:'name',label:'Nome do cliente',type:'string',required:true,description:'Nome completo de quem participa.'},{name:'email',label:'E-mail do cliente',type:'string',required:true,description:'E-mail para o convite.'},{name:'start',label:'Início',type:'string',required:true,description:'Data e hora ISO 8601 com fuso horário.'},{name:'end',label:'Fim',type:'string',required:true,description:'Data e hora ISO 8601 com fuso horário.'},{name:'timezone',label:'Fuso horário',type:'string',required:true,description:'Fuso IANA; por exemplo America/Sao_Paulo.'}],bodyTemplate:'',responsePath:'',successPath:'success',referencePath:'bookingId'},
  custom:{name:'',title:'',description:'',method:'POST',effect:'read',requireConfirmation:false,fields:[],bodyTemplate:'',responsePath:'',successPath:'',referencePath:''}
};
function actionSelect(id,values,current){const input=make('select');input.id=id;for(const [value,title]of values){const option=make('option',title);option.value=value;input.append(option);}input.value=current;return input;}
function actionDialogMessage(node,message='',error=false){node.textContent=message;node.hidden=!message;node.dataset.error=String(error);}
async function openActionEditor(value,templateKey='custom'){
  if(!canManageActions())return;
  if(actionDialog?.open){actionDialog.focus();return;}
  const dialog=make('dialog',undefined,'agent-action-dialog');dialog.id='agent-action-dialog';actionDialog=dialog;dialog.setAttribute('aria-labelledby','action-dialog-title');dialog.dataset.permission='ai.manage integrations.manage';
  const heading=make('div',undefined,'agent-connection-header');const title=make('div');title.append(make('p','AÇÕES & INTEGRAÇÕES','eyebrow'),make('h2',value?'Configure sua ação':'Conecte uma nova ação'));title.querySelector('h2').id='action-dialog-title';const close=action('',()=>dialog.close(),'agent-dialog-close');close.append(icon('x'));close.setAttribute('aria-label','Fechar configuração da ação');heading.append(title,close);dialog.append(heading);
  const loading=make('p','Preparando a configuração…','agent-action-loading');dialog.append(loading);document.body.append(dialog);dialog.addEventListener('close',()=>{dialog.querySelectorAll('input[type=password]').forEach(input=>input.value='');dialog.remove();});dialog.showModal();
  try{
    let config=value?await api('/ai/actions/'+encodeURIComponent(value.id)):clone(defaultActionTemplates[templateKey]||defaultActionTemplates.custom);config=config.action||config;
    if(!value){try{if(!actionTemplates.length){const data=await api('/ai/actions/templates');actionTemplates=Array.isArray(data)?data:data.templates||[];}const template=actionTemplates.find(item=>item.key===templateKey);if(template)config={...config,...template};}catch{}}
    if(!dialog.open)return;loading.remove();renderActionEditor(dialog,config,Boolean(value),templateKey);
  }catch(error){loading.textContent=error.message;loading.dataset.error='true';}
}
function renderActionEditor(dialog,config,isEdit,templateKey){
  const editor=make('form',undefined,'agent-action-form');editor.autocomplete='off';const intro=make('p','Configure uma API HTTPS ou um webhook do seu conector. Estes dados ficam no servidor; o modelo recebe apenas a descrição da ação e os campos permitidos.','agent-action-intro');editor.append(intro);
  if(!isEdit){const template=actionSelect('action-template',[['custom','Configuração personalizada'],['availability','Consultar horários de uma agenda'],['book_meeting','Agendar reunião']],templateKey);template.onchange=()=>{if(editor.dataset.edited==='true'&&!confirm('Trocar o modelo descarta os campos que você já preencheu nesta ação. Continuar?')){template.value=templateKey;return;}editor.remove();renderActionEditor(dialog,clone(defaultActionTemplates[template.value]),false,template.value);};editor.append(field('Comece com um modelo',template));}
  const title=textControl('action-title',config.title,{maxLength:80,placeholder:'Ex.: Consultar horários da equipe'});title.required=true;
  const name=textControl('action-name',config.name,{maxLength:64,placeholder:'consultar_horarios'});name.pattern='[a-z][a-z0-9_]{0,63}';name.required=true;name.spellcheck=false;
  const description=textControl('action-description',config.description,{textarea:true,rows:3,maxLength:1000,placeholder:'Explique quando o agente deve usar esta ação e qual resultado ela entrega.'});description.required=true;
  const grid=make('div',undefined,'agent-action-grid');grid.append(field('Nome da ação *',title),field('Identificador técnico *',name,'Letras minúsculas, números e sublinhado. Comece com uma letra.'));editor.append(grid,field('Quando o agente deve usar? *',description));
  const connection=make('section',undefined,'agent-action-editor-section');connection.append(make('h3','Conexão com a ferramenta'));
  const method=actionSelect('action-method',[['GET','GET · consultar dados'],['POST','POST · enviar dados']],config.method||'POST'),url=textControl('action-url',config.url,{maxLength:2000,placeholder:'https://sua-agenda.com/api ou https://seu-conector.com/webhook'});url.type='url';url.required=true;
  const connectionGrid=make('div',undefined,'agent-action-grid');connectionGrid.append(field('Método',method),field('URL HTTPS *',url,'O destino precisa aceitar os campos definidos abaixo. O CRM não cria a conexão externa.'));connection.append(connectionGrid);
  const headers=make('div',undefined,'agent-action-headers'),headerHeading=make('div',undefined,'agent-action-subheading');headerHeading.append(make('strong','Autenticação e cabeçalhos'));const headerRows=make('div',undefined,'agent-action-header-rows');const originalHeaders=Object.keys(config.headers||{}),removedHeaders=new Set();
  function headerRow(headerName='',configured=false){const row=make('div',undefined,'agent-action-header-row');row.dataset.originalName=headerName;const key=textControl('',headerName,{maxLength:100,placeholder:'Ex.: Authorization'});key.removeAttribute('id');key.setAttribute('aria-label','Nome do cabeçalho');key.dataset.headerName='true';
    const secret=make('input');secret.type='password';secret.autocomplete='new-password';secret.maxLength=8192;secret.placeholder=configured?'Valor protegido · deixe vazio para manter':'Ex.: Bearer seu_token';secret.setAttribute('aria-label','Valor protegido do cabeçalho');secret.dataset.headerValue='true';const remove=action('',()=>{if(row.dataset.originalName)removedHeaders.add(row.dataset.originalName);row.remove();updatePreview();},'agent-file-remove');remove.append(icon('x'));remove.setAttribute('aria-label','Remover cabeçalho');row.append(key,secret,remove);headerRows.append(row);}
  for(const key of originalHeaders)headerRow(key,true);headerHeading.append(action('+ Cabeçalho',()=>{headerRow();editor.dataset.edited='true';},'agents-quiet'));headers.append(headerHeading,make('p','Valores são protegidos. Ao editar, deixe o valor em branco para manter a credencial salva.','agent-field-help'),headerRows);connection.append(headers);editor.append(connection);
  const fieldsSection=make('section',undefined,'agent-action-editor-section');fieldsSection.append(make('h3','O que a IA pode informar'),make('p','Defina campos fechados para a ferramenta. O agente não pode escolher outro destino nem criar parâmetros fora desta lista.','agent-setting-description'));const fieldRows=make('div',undefined,'agent-action-field-rows');
  function addField(value={}){const row=make('div',undefined,'agent-action-argument');row.actionFieldMetadata={...value};const rowTop=make('div',undefined,'agent-action-argument-top');const key=textControl('',value.name,{maxLength:64,placeholder:'Ex.: start'});key.removeAttribute('id');key.pattern='[a-z][a-z0-9_]{0,63}';key.required=true;key.dataset.argumentName='true';const label=textControl('',value.label,{maxLength:100,placeholder:'Ex.: Início da reunião'});label.removeAttribute('id');label.dataset.argumentLabel='true';
    const type=actionSelect('',[['string','Texto'],['number','Número'],['boolean','Sim ou não']],value.type||'string');type.removeAttribute('id');type.dataset.argumentType='true';const required=make('input');required.type='checkbox';required.checked=value.required!==false;required.dataset.argumentRequired='true';const requiredLabel=make('label',undefined,'agent-action-required');requiredLabel.append(required,make('span','Obrigatório'));
    const remove=action('',()=>{row.remove();updatePreview();},'agent-file-remove');remove.append(icon('x'));remove.setAttribute('aria-label','Remover campo');rowTop.append(field('Identificador',key),field('Nome amigável',label),field('Tipo',type),requiredLabel,remove);const description=textControl('',value.description,{maxLength:500,placeholder:'Oriente a IA sobre o formato e o significado deste campo.'});description.removeAttribute('id');description.dataset.argumentDescription='true';row.append(rowTop,field('Orientação para o agente',description));fieldRows.append(row);}
  for(const value of config.fields||[])addField(value);fieldsSection.append(fieldRows,action('+ Adicionar campo',()=>{if(fieldRows.children.length>=20)return actionDialogMessage(status,'Use até 20 campos nesta ação.',true);addField();editor.dataset.edited='true';},'agents-secondary'));editor.append(fieldsSection);
  const outcome=make('section',undefined,'agent-action-editor-section');outcome.append(make('h3','Como o resultado é confirmado'));
  const effect=actionSelect('action-effect',[['read','Consulta · não altera dados'],['write','Alteração · cria ou modifica dados']],config.effect||'read');const confirmation=make('input');confirmation.type='checkbox';confirmation.id='action-confirmation';confirmation.checked=config.requireConfirmation!==false;const confirmationLabel=make('label',undefined,'agent-action-confirmation');confirmationLabel.append(confirmation,make('span','Pedir confirmação do cliente antes de executar'));outcome.append(field('Tipo de ação',effect),confirmationLabel);
  const confirmationHelp=make('p','Sem essa opção, uma ação de alteração pode ser executada sem uma confirmação adicional do cliente.','agent-field-help');outcome.append(confirmationHelp);
  const outcomeHelp=make('p','Para agendar, o retorno deve confirmar que o compromisso foi criado. Resposta vazia, pendente ou sem confirmação não será anunciada como reunião marcada.','agent-action-safety');outcomeHelp.prepend(pictogram('shield'));outcome.append(outcomeHelp);
  const enabled=make('input');enabled.type='checkbox';enabled.id='action-enabled';enabled.checked=config.enabled!==false;const activeLabel=make('label',undefined,'agent-action-confirmation');activeLabel.append(enabled,make('span','Disponibilizar esta ação para os agentes autorizados'));outcome.append(activeLabel);editor.append(outcome);
  const advanced=make('details',undefined,'agent-action-advanced');advanced.append(make('summary','Formato da requisição e leitura do retorno'));
  const body=textControl('action-body-template',config.bodyTemplate,{textarea:true,rows:6,maxLength:16000,placeholder:'Opcional. Ex.: {"nome":"{{args.name}}","inicio":"{{args.start}}"}'});advanced.append(field('Corpo JSON da requisição',body,'Deixe vazio para usar o formato padrão com arguments, lead e context. O GET envia os campos autorizados como parâmetros. Variáveis: {{args.campo}}, {{lead.id}} e {{context.account}}.'));
  const responsePath=textControl('action-response-path',config.responsePath,{maxLength:120,placeholder:'Ex.: data'}),successPath=textControl('action-success-path',config.successPath,{maxLength:120,placeholder:'Ex.: success'}),referencePath=textControl('action-reference-path',config.referencePath,{maxLength:120,placeholder:'Ex.: bookingId'});const paths=make('div',undefined,'agent-action-response-grid');paths.append(field('Dados retornados à IA',responsePath,'Opcional: caminho até os dados relevantes.'),field('Confirmação da operação',successPath,'Opcional: campo que precisa retornar true.'),field('Identificador do compromisso',referencePath,'Opcional: caminho até o ID criado.'));advanced.append(paths);editor.append(advanced);
  const previewSection=make('details',undefined,'agent-action-preview');previewSection.append(make('summary','Prévia do que a ferramenta recebe'));const preview=make('pre');previewSection.append(preview,make('p','Esta prévia não faz chamadas externas nem testa as credenciais. O formato exato deve seguir a API ou o conector escolhido.','agent-field-help'));editor.append(previewSection);
  function argumentsValue(){return [...fieldRows.children].map(row=>({...row.actionFieldMetadata,name:row.querySelector('[data-argument-name]').value.trim(),label:row.querySelector('[data-argument-label]').value.trim(),type:row.querySelector('[data-argument-type]').value,required:row.querySelector('[data-argument-required]').checked,description:row.querySelector('[data-argument-description]').value.trim()}));}
  function updatePreview(){const sample=Object.fromEntries(argumentsValue().filter(value=>value.name).map(value=>[value.name,value.type==='number'?0:value.type==='boolean'?true:`<${value.label||value.name}>`]));preview.textContent=JSON.stringify({arguments:sample,lead:{id:'<lead>'},context:{account:'<número de origem>'}},null,2);}
  function updateEffect(){confirmationLabel.hidden=effect.value!=='write';confirmationHelp.hidden=effect.value!=='write'||confirmation.checked;outcomeHelp.hidden=effect.value!=='write';body.closest('label').hidden=method.value==='GET';}
  confirmation.onchange=updateEffect;effect.onchange=()=>{if(effect.value==='write')confirmation.checked=true;updateEffect();};method.onchange=updateEffect;
  const status=make('p',undefined,'agent-validation-feedback');status.id='action-editor-feedback';status.hidden=true;status.setAttribute('role','status');editor.append(status);
  const footer=make('div',undefined,'agent-action-footer');const buttons=make('div',undefined,'agent-action-footer-buttons');const cancel=action('Cancelar',()=>dialog.close(),'agents-secondary'),submit=make('button',isEdit?'Salvar ação':'Criar ação','primary');submit.id='action-save';submit.type='submit';buttons.append(cancel,submit);
  if(isEdit){const remove=action('Excluir ação',async()=>{if(!canManageActions()||!confirm('Excluir esta ação? Os agentes deixam de executá-la.'))return;remove.disabled=true;try{await api('/ai/actions/'+encodeURIComponent(config.id),'DELETE');agentActions=agentActions.filter(item=>item.id!==config.id);if(draft){draft.actionIds=(draft.actionIds||[]).filter(id=>id!==config.id);renderActionChoices();readDraft();}dialog.close();showMessage('Ação excluída. Revise as autorizações dos agentes que a utilizavam.');}catch(error){actionDialogMessage(status,error.message,true);}finally{remove.disabled=false;}},'agent-delete');footer.append(remove);}footer.append(buttons);editor.append(footer);
  let busy=false;editor.addEventListener('input',event=>{if(event.target.id!=='action-template')editor.dataset.edited='true';updatePreview();});editor.addEventListener('change',event=>{if(event.target.id!=='action-template')editor.dataset.edited='true';updatePreview();});
  editor.addEventListener('submit',async event=>{event.preventDefault();if(busy||!canManageActions())return;if(!editor.reportValidity())return;
    let endpoint;try{endpoint=new URL(url.value.trim());}catch{return actionDialogMessage(status,'Informe uma URL HTTPS válida para a ferramenta.',true);}if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password)return actionDialogMessage(status,'Use uma URL HTTPS sem usuário ou senha embutidos.',true);
    const fields=argumentsValue();if(new Set(fields.map(value=>value.name)).size!==fields.length)return actionDialogMessage(status,'Use um identificador diferente para cada campo.',true);
    if(body.value.trim()&&method.value!=='GET'){try{JSON.parse(body.value);}catch{return actionDialogMessage(status,'O corpo da requisição deve ser JSON válido. Coloque as variáveis dentro de aspas.',true);}}
    const headerValues={};for(const row of headerRows.children){const key=row.querySelector('[data-header-name]').value.trim(),value=row.querySelector('[data-header-value]').value;const original=row.dataset.originalName;if(original&&original!==key)removedHeaders.add(original);if(!key){if(value)return actionDialogMessage(status,'Dê um nome ao cabeçalho preenchido.',true);continue;}if(Object.keys(headerValues).some(name=>name.toLowerCase()===key.toLowerCase()))return actionDialogMessage(status,'Use cada cabeçalho apenas uma vez.',true);if(!value&&!originalHeaders.includes(key))return actionDialogMessage(status,'Informe o valor do novo cabeçalho ou remova a linha.',true);headerValues[key]=value;}
    const payload={title:title.value.trim(),name:name.value.trim(),description:description.value.trim(),method:method.value,url:url.value.trim(),headers:headerValues,removeHeaders:[...removedHeaders],fields,effect:effect.value,requireConfirmation:effect.value==='write'?confirmation.checked:false,enabled:enabled.checked,bodyTemplate:method.value==='GET'?'':body.value.trim(),responsePath:responsePath.value.trim(),successPath:successPath.value.trim(),referencePath:referencePath.value.trim()};
    busy=true;submit.disabled=true;submit.textContent='Salvando…';actionDialogMessage(status);
    try{const raw=await api('/ai/actions'+(isEdit?'/'+encodeURIComponent(config.id):''),isEdit?'PATCH':'POST',payload);const saved=raw.action||raw;agentActions=isEdit?agentActions.map(item=>item.id===saved.id?saved:item):[...agentActions,saved];if(draft&&!isEdit){draft.actionIds=[...new Set([...(draft.actionIds||[]),saved.id])];}renderActionChoices();readDraft();dialog.close();showMessage(isEdit?'Ação atualizada. As credenciais continuam protegidas.':'Ação criada e selecionada. Salve o agente para autorizar seu uso.');}
    catch(error){actionDialogMessage(status,error.message,true);}finally{busy=false;if(submit.isConnected){submit.disabled=false;submit.textContent=isEdit?'Salvar ação':'Criar ação';}}
  });
  dialog.append(editor);updatePreview();updateEffect();title.focus();
}

function buildModelSidebar(){
  side.append(make('p','CONEXÃO & MODELO','eyebrow'),make('h3','A inteligência por trás do agente'));
  const provider=make('select');provider.id='agent-provider';for(const item of providers){const option=make('option',item.name||providerNames[item.id]);option.value=item.id;provider.append(option);}provider.value=draft.provider;
  if(!provider.value){const fallback=make('option',providerNames[draft.provider]||draft.provider);fallback.value=draft.provider;provider.append(fallback);provider.value=draft.provider;}
  provider.onchange=()=>{draft.provider=provider.value;populateModels('');readDraft();};
  const model=make('select');model.id='agent-model';model.onchange=()=>{updateModelNote();readDraft();};
  side.append(field('Provedor de IA',provider));const badge=make('div',undefined,'agent-provider-badge');badge.id='agent-provider-badge';side.append(badge,field('Modelo do agente',model));
  const note=make('div',undefined,'agent-model-detail');note.id='agent-model-detail';side.append(note,action('Gerenciar conexão',()=>openConnections($('agent-provider').value),'agent-connect-link'));
  const budget=make('p','Modelos mais potentes costumam ter custo maior por token. O total depende do tamanho das mensagens, das fontes consultadas e da resposta.','agent-cost-note');budget.prepend(pictogram('help'));side.append(budget);
  const readiness=make('div',undefined,'agent-readiness');readiness.id='agent-readiness';side.append(readiness);
}
function populateModels(selected){
  const provider=providers.find(item=>item.id===$('agent-provider').value);const select=$('agent-model');select.replaceChildren();
  const models=provider?.models||[];
  if(!models.length){const option=make('option','Conecte o provedor para listar os modelos');option.value=selected||provider?.model||'';select.append(option);}
  else for(const model of models){const option=make('option',`${model.name||model.id} · ${model.powerLabel||'Capacidade não classificada'} · ${model.costLabel||'Consulte o preço'}`);option.value=model.id;select.append(option);}
  if(selected&&!models.some(item=>item.id===selected)&&models.length){const option=make('option',`${selected} · Modelo salvo`);option.value=selected;select.prepend(option);}
  select.value=selected||provider?.model||models[0]?.id||select.options[0]?.value||'';
  if(!select.value&&select.options.length)select.selectedIndex=0;
  updateModelNote();
}
function updateModelNote(){
  const provider=providers.find(item=>item.id===$('agent-provider').value);const model=provider?.models?.find(item=>item.id===$('agent-model').value);const badge=$('agent-provider-badge');badge.replaceChildren();
  const status=statusFor(provider);badge.className='agent-provider-badge '+status.className;badge.append(make('span',undefined,'agent-status-dot'),make('span',status.label));
  const note=$('agent-model-detail');note.replaceChildren();
  const rating=make('div',undefined,'agent-model-power');rating.setAttribute('aria-hidden','true');const levels={economy:1,balanced:2,advanced:3};for(let i=1;i<=3;i++){const bar=make('span');bar.dataset.on=String(i<=(levels[model?.tier]||0));rating.append(bar);}
  note.append(rating,make('strong',model?.powerLabel||'Modelo selecionado'),make('small',model?.costLabel||'Consulte a tabela de preços do provedor'));
  if(provider?.modelsUpdatedAt)note.append(make('small','Catálogo atualizado em '+formattedDate(provider.modelsUpdatedAt),'agent-catalog-date'));
  else note.append(make('small','Conecte o provedor para atualizar os modelos disponíveis.','agent-catalog-date'));
}
function updateReadiness(){
  const box=$('agent-readiness');if(!box||!draft)return;box.replaceChildren(make('strong','Antes de colocar em ação'));
  const provider=providers.find(item=>item.id===$('agent-provider')?.value);
  const checks=[['Conexão validada',provider?.validationStatus==='valid'],['Identidade definida',Boolean($('agent-identity')?.value.trim()||$('agent-instructions')?.value.trim())],['Conhecimento adicionado',Boolean(knowledge.length||$('agent-knowledge')?.value.trim())],['Limites definidos',Boolean($('agent-rules')?.value.trim()&&$('agent-transfer')?.value.trim())]];
  for(const [label,done]of checks){const row=make('div',undefined,'agent-ready-item');row.dataset.done=String(Boolean(done));row.append(pictogram(done?'check':'help'),make('span',label));box.append(row);}
  const chars=Object.values(draft.training||{}).join('').length+(draft.instructions||'').length;
  if($('agent-character-count'))$('agent-character-count').textContent=`${chars.toLocaleString('pt-BR')} caracteres nas instruções e no treinamento`;
}
async function saveAgent({silent=false}={}){
  if(saveBusy||!draft)return false;
  const selected=currentId;const values=payload();
  if(!Number.isInteger(values.responseDelaySeconds)||values.responseDelaySeconds<0||values.responseDelaySeconds>120){changeTab('behavior');showMessage('Informe um tempo de espera inteiro entre 0 e 120 segundos.',true);$('agent-response-delay')?.focus();return false;}
  if(!values.handoffMessage){changeTab('behavior');showMessage('Defina o aviso enviado antes de transferir para uma pessoa.',true);$('agent-handoff-message')?.focus();return false;}if(values.enabled&&providers.find(item=>item.id===values.provider)?.validationStatus!=='valid'){showMessage('Conecte e valide o provedor antes de disponibilizar este agente. Você pode salvar o restante como rascunho.',true);return false;}if(!values.name){showMessage('Dê um nome ao agente antes de salvar.',true);$('agent-name')?.focus();return false;}
  saveBusy=true;updateSaveState();
  try{
    const saved=await api('/ai/agents/'+encodeURIComponent(selected),'PATCH',values);
    agents=agents.map(item=>item.id===saved.id?saved:item);if(saved.isDefault)agents=agents.map(item=>({...item,isDefault:item.id===saved.id}));
    if(selected===currentId){draft=normalAgent(saved);draftBaseline=JSON.stringify(values);setDirty(JSON.stringify(payload())!==draftBaseline);editorHeading.querySelector('h2').textContent=saved.name;}
    renderRail();renderOverview();if(!silent)showMessage('Agente salvo. Suas instruções e permissões foram atualizadas.');return true;
  }catch(error){showMessage(error.message,true);return false;}
  finally{saveBusy=false;updateSaveState();}
}
async function duplicateAgent(){
  if(!draft)return;if(dirty&&!(await saveAgent({silent:true})))return;
  try{const copy=await api('/ai/agents/'+encodeURIComponent(currentId)+'/duplicate','POST',{});agents.push(copy);currentId=copy.id;dirty=false;renderRail();renderOverview();await loadAgent(copy.id);showMessage('Cópia criada como rascunho, com suas fontes de conhecimento.');}catch(error){showMessage(error.message,true);}
}
async function deleteAgent(){
  if(!draft||!confirm(`Excluir o agente “${draft.name}” e suas fontes de conhecimento?`))return;
  try{await api('/ai/agents/'+encodeURIComponent(currentId),'DELETE');agents=agents.filter(item=>item.id!==currentId);draft=undefined;dirty=false;currentId=agents[0]?.id||'';renderRail();renderOverview();if(currentId)await loadAgent(currentId);else renderEmpty();showMessage('Agente excluído.');}catch(error){showMessage(error.message,true);}
}
function buildKnowledgePanel(panel){
  panel.append(panelIntro('Conhecimento que acompanha seu negócio','Envie documentos, imagens e referências para este agente consultar nas respostas.','bookmark'));
  const training=textControl('agent-knowledge',draft.training.knowledge,{textarea:true,rows:5,placeholder:'Descreva seus produtos, serviços, preços, processos e diferenciais.'});panel.append(field('Contexto do negócio',training));
  const zone=make('div',undefined,'agent-dropzone');zone.id='agent-dropzone';zone.tabIndex=0;zone.setAttribute('role','group');zone.setAttribute('aria-label','Adicionar arquivos de conhecimento. Arraste arquivos ou use Control V para colar.');zone.append(pictogram('bookmark','agent-drop-icon'),make('strong','Arraste seus arquivos para cá'),make('p','ou cole arquivos e imagens com Ctrl+V / ⌘V'));
  const controls=make('div',undefined,'agent-upload-actions');const input=make('input');input.type='file';input.multiple=true;input.accept='.pdf,.docx,.txt,.md,.csv,.json,.html,.jpg,.jpeg,.png';input.hidden=true;input.id='agent-file-input';
  const folder=make('input');folder.type='file';folder.multiple=true;folder.setAttribute('webkitdirectory','');folder.hidden=true;folder.id='agent-folder-input';
  const add=action('Escolher arquivos',()=>input.click(),'agents-secondary');add.prepend(pictogram('bookmark'));
  controls.append(add,action('Selecionar pasta',()=>folder.click(),'agents-quiet'),action('Colar',()=>{zone.focus();showMessage('Com esta área selecionada, use Ctrl+V ou ⌘V para colar arquivos, imagens ou texto.');},'agents-quiet'));
  zone.append(controls,make('small','PDF, DOCX, TXT, MD, CSV, JSON, HTML, JPG e PNG · até 8 MB por arquivo · 20 fontes por agente'),input,folder);
  input.onchange=()=>{uploadFiles([...input.files]);input.value='';};folder.onchange=()=>{uploadFiles([...folder.files]);folder.value='';};
  zone.ondragover=event=>{event.preventDefault();zone.classList.add('is-dragging');};zone.ondragleave=event=>{if(!zone.contains(event.relatedTarget))zone.classList.remove('is-dragging');};zone.ondrop=event=>{event.preventDefault();zone.classList.remove('is-dragging');uploadFiles([...event.dataTransfer.files]);};
  zone.onpaste=event=>{const files=[...event.clipboardData.files];if(files.length){event.preventDefault();uploadFiles(files);}else{const text=event.clipboardData.getData('text/plain');if(text.trim()){event.preventDefault();uploadFiles([new File([text],`Texto-colado-${new Date().toISOString().slice(0,10)}.txt`,{type:'text/plain'})]);}}};
  panel.append(zone);
  const upload=make('p',undefined,'agent-upload-progress');upload.id='agent-upload-progress';upload.hidden=true;upload.setAttribute('role','status');panel.append(upload);
  const sources=make('div',undefined,'agent-sources-heading');sources.append(make('h4','Fontes deste agente'),make('span',String(knowledge.length),'agents-count'));panel.append(sources);
  fileList=make('div',undefined,'agent-knowledge-list');fileList.id='agent-knowledge-list';panel.append(fileList);
  const saved=make('details',undefined,'agent-saved-knowledge');saved.append(make('summary','Adicionar uma mensagem salva como conhecimento'));
  const chooser=make('select');chooser.id='agent-saved-source';chooser.setAttribute('aria-label','Mensagem salva para adicionar como conhecimento');const placeholder=make('option','Escolha uma mensagem salva');placeholder.value='';chooser.append(placeholder);
  for(const item of quickReplies){const supported=item.body?.trim()||item.attachment&&allowedExtensions.test(item.attachment.name);if(!supported)continue;const option=make('option',item.title);option.value=item.id;chooser.append(option);}
  const row=make('div',undefined,'agent-saved-source-row');row.append(chooser,action('Adicionar fonte',addSavedKnowledge,'agents-secondary'));saved.append(row,make('p','O conteúdo será copiado para as fontes deste agente. Autorizar o envio do arquivo ao cliente é uma configuração separada.'));panel.append(saved,make('p','PDFs digitalizados sem texto precisam passar por OCR antes do envio. As fontes são consultadas por trechos relevantes; imagens podem ser analisadas visualmente.','agent-inline-note'));
}
async function fileBase64(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(new Error('Não foi possível ler o arquivo '+file.name));reader.readAsDataURL(file);});}
async function uploadFiles(files){
  if(!files.length||!draft)return;if(uploadsBusy){showMessage('Aguarde o envio atual terminar antes de adicionar mais arquivos.',true);return;}
  const id=currentId;const accepted=files.filter(file=>allowedExtensions.test(file.name));const rejected=files.filter(file=>!allowedExtensions.test(file.name));
  if(!accepted.length){showMessage('Selecione arquivos nos formatos indicados. Arquivos ZIP, áudio e vídeo não são fontes de conhecimento nesta versão.',true);return;}
  if(knowledge.length+accepted.length>20){showMessage('Cada agente pode ter até 20 fontes. Remova uma fonte ou selecione menos arquivos.',true);return;}
  uploadsBusy=true;const progress=$('agent-upload-progress');progress.hidden=false;const errors=[];let added=0;
  try{
    for(let i=0;i<accepted.length;i++){
      const file=accepted[i];progress.textContent=`Enviando e preparando ${i+1} de ${accepted.length}: ${file.name}`;
      if(!file.size||file.size>maxFileBytes){errors.push(`${file.name}: use um arquivo de até 8 MB com conteúdo.`);continue;}
      try{const source=await api('/ai/agents/'+encodeURIComponent(id)+'/knowledge','POST',{name:file.name,mime:file.type||'application/octet-stream',data:await fileBase64(file)});if(currentId===id)knowledge.push(source);added++;if(currentId===id)renderKnowledgeFiles();}
      catch(error){errors.push(file.name+': '+error.message);}
    }
    if(rejected.length)errors.push(`${rejected.length} arquivo(s) com formato não suportado foram ignorados.`);
    const message=[added?`${added} fonte(s) preparada(s) para consulta.`:'Nenhuma fonte foi adicionada.',...errors].join(' ');showMessage(message,errors.length>0);
    const agent=agents.find(item=>item.id===id);if(agent)agent.knowledgeCount=(agent.knowledgeCount||0)+added;renderRail();if(currentId===id)updateReadiness();
  }finally{uploadsBusy=false;if(progress.isConnected){progress.textContent=added?`${added} fonte(s) pronta(s) para consulta.`:'Envio concluído. Confira os avisos acima.';}}
}
function renderKnowledgeFiles(){
  if(!fileList)return;fileList.replaceChildren();const count=form.querySelector('.agent-sources-heading .agents-count');if(count)count.textContent=knowledge.length;
  if(!knowledge.length){const empty=make('p','Nenhuma fonte enviada ainda. Adicione os documentos que ajudam este agente a responder melhor.','agent-files-empty');fileList.append(empty);return;}
  for(const source of knowledge){
    const row=make('div',undefined,'agent-knowledge-file');const text=make('div',undefined,'agent-knowledge-info');text.append(make('strong',source.name),make('small',`${formatSize(source.size)} · ${source.kind==='image'?'Referência visual':`${Number(source.characters||0).toLocaleString('pt-BR')} caracteres · ${source.chunks||0} trechos`}`));
    const status=make('span','Pronto para consulta','agent-source-ready');status.prepend(pictogram('check'));
    const remove=action('',()=>removeKnowledge(source),'agent-file-remove');remove.append(icon('x'));remove.setAttribute('aria-label','Remover fonte '+source.name);remove.title='Remover fonte';row.append(pictogram(source.kind==='image'?'layout':'bookmark','agent-file-symbol'),text,status,remove);fileList.append(row);
  }
}
async function removeKnowledge(source){
  if(!confirm('Remover a fonte “'+source.name+'” deste agente?'))return;const id=currentId;
  try{await api('/ai/agents/'+encodeURIComponent(id)+'/knowledge/'+encodeURIComponent(source.id),'DELETE');if(currentId===id){knowledge=knowledge.filter(item=>item.id!==source.id);renderKnowledgeFiles();updateReadiness();}showMessage('Fonte removida.');}catch(error){showMessage(error.message,true);}
}
function refreshSavedSourceChoices(){
  const chooser=$('agent-saved-source');if(!chooser)return;const previous=chooser.value;chooser.replaceChildren();const placeholder=make('option','Escolha uma mensagem salva');placeholder.value='';chooser.append(placeholder);
  for(const item of quickReplies){if(!item.body?.trim()&&!(item.attachment&&allowedExtensions.test(item.attachment.name)))continue;const option=make('option',item.title);option.value=item.id;chooser.append(option);}
  if([...chooser.options].some(option=>option.value===previous))chooser.value=previous;
}
async function addSavedKnowledge(){
  const id=Number($('agent-saved-source').value);const item=quickReplies.find(value=>value.id===id);if(!item)return showMessage('Escolha uma mensagem salva para adicionar.',true);
  try{
    const files=[];
    if(item.body?.trim())files.push(new File([item.body],item.title.replace(/[\\/:*?"<>|]/g,'-')+'.txt',{type:'text/plain'}));
    if(item.audio_id&&item.attachment&&allowedExtensions.test(item.attachment.name)){
      const response=await fetch('/api/media/'+item.audio_id,{credentials:'same-origin'});if(!response.ok)throw new Error('O anexo desta mensagem não está disponível.');const blob=await response.blob();files.push(new File([blob],item.attachment.name,{type:blob.type||item.attachment.mime}));
    }
    if(!files.length)throw new Error('Esta mensagem não contém texto ou um arquivo de conhecimento compatível.');await uploadFiles(files);
  }catch(error){showMessage(error.message,true);}
}
function renderSavedPermissions(){
  const target=$('agent-send-permissions');if(!target||!draft)return;const selected=new Set(draft.attachmentIds);target.replaceChildren();
  const available=quickReplies.filter(item=>item.attachment&&item.attachment.kind!=='audio');
  if(!available.length){target.append(make('div','Nenhum arquivo compartilhável nas mensagens salvas. Cadastre fotos, vídeos ou documentos para autorizar seu envio.','agent-files-empty'));return;}
  for(const item of available){
    const label=make('label',undefined,'agent-send-permission');const input=make('input');input.type='checkbox';input.value=item.id;input.dataset.sendAttachment='true';input.checked=selected.has(item.id);const copy=make('span');copy.append(make('strong',item.title),make('small',item.attachment.name));label.append(input,pictogram('bookmark'),copy);target.append(label);
  }
}
function buildTestPanel(panel){
  panel.append(panelIntro('Teste uma conversa de verdade','Experimente as instruções e as fontes antes de disponibilizar o agente.','messages'));
  const warning=make('p','Este teste consulta o provedor e pode consumir tokens. As ações externas são simuladas: nenhum agendamento ou alteração é realizado. O teste não aguarda o intervalo da conversa. Alterações do agente são salvas antes do envio.','agent-test-cost');warning.prepend(pictogram('help'));panel.append(warning);
  const log=make('div',undefined,'agent-test-log');log.id='agent-test-log';log.setAttribute('role','log');log.setAttribute('aria-label','Conversa de teste do agente');log.setAttribute('aria-live','polite');
  panel.append(log);const compose=make('div',undefined,'agent-test-compose');const input=textControl('agent-test-input','',{textarea:true,rows:3,maxLength:4000,placeholder:'Ex.: Olá! Quero saber mais sobre os serviços e os próximos passos.'});input.setAttribute('aria-label','Mensagem para testar o agente');
  const send=action('Enviar teste',runAgentTest,'primary');send.id='agent-test-send';compose.append(input,send);panel.append(action('Novo atendimento',resetAgentTest,'agents-secondary'),compose);renderTranscript();if(testSessions.get(currentId)?.closed){input.disabled=true;send.disabled=true;}
}
function renderTranscript(){
  const log=$('agent-test-log')||form?.querySelector('#agent-test-log');if(!log)return;log.replaceChildren();const entries=transcriptByAgent.get(currentId)||[];
  if(!entries.length){const empty=make('div',undefined,'agent-test-empty');empty.append(pictogram('messages'),make('strong','Veja como seu agente responde'),make('p','Envie uma pergunta que seus clientes fariam.'));log.append(empty);return;}
  for(const entry of entries){const bubble=make('div',undefined,'agent-test-message '+(entry.role==='user'?'is-user':''));bubble.append(make('small',entry.role==='user'?'Você':entry.name||'Agente'),make('p',entry.text));if(entry.attachment){
    const file=entry.attachment,preview=make('div',undefined,'agent-test-attachment'),url=typeof file.url==='string'&&/^\/api\/media\/[1-9]\d*$/.test(file.url)?file.url:null;
    preview.append(make('strong',file.name||file.title||'Arquivo autorizado'));
    if(url){if(file.kind==='image'){const image=make('img');image.src=url;image.alt=file.title||file.name||'Imagem selecionada pelo agente';image.loading='lazy';preview.append(image);}else if(file.kind==='video'){const video=make('video');video.src=url;video.controls=true;video.preload='metadata';preview.append(video);}const link=make('a','Abrir arquivo');link.href=url;link.target='_blank';link.rel='noopener noreferrer';preview.append(link);}
    preview.append(make('small','Envio simulado no teste · nenhum arquivo enviado ao cliente'));bubble.append(preview);
  }if(entry.sources?.length){const sources=make('span','Fontes consultadas: '+entry.sources.map(item=>item.name).join(', '),'agent-test-sources');bubble.append(sources);}if(entry.actions?.length){const traces=make('div',undefined,'agent-test-action-traces');const statuses={preview:'Simulação',confirmation_required:'Aguardando confirmação',succeeded:'Confirmada',uncertain:'Sem confirmação',failed:'Não concluída',cancelled:'Interrompida'};for(const item of entry.actions){const title=agentActions.find(action=>action.name===item.name)?.title||item.name||'Ação';const tag=make('span',`${statuses[item.status]||'Ação'} · ${title}`);traces.append(tag);}bubble.append(traces);}if(entry.meta)bubble.append(make('small',entry.meta,'agent-test-meta'));log.append(bubble);}
  log.scrollTop=log.scrollHeight;
}
async function runAgentTest(){
  const input=$('agent-test-input'),button=$('agent-test-send');const message=input.value.trim();if(!message)return;const id=currentId;const agentName=draft?.name||'Agente';if(testingAgents.has(id)||testSessions.get(id)?.closed)return;testingAgents.add(id);button.disabled=true;
  try{
    if(dirty&&!(await saveAgent({silent:true})))return;
    const entries=transcriptByAgent.get(id)||[];entries.push({role:'user',text:message});transcriptByAgent.set(id,entries);input.value='';renderTranscript();
    button.textContent='Consultando o agente…';const result=await api('/ai/agents/'+encodeURIComponent(id)+'/test','POST',{message,sessionId:testSessions.get(id)?.id||storedTestId(id),eventId:crypto.randomUUID()});
    entries.push({role:'agent',name:agentName,text:result.handoff?result.handoffMessage||defaultHandoffMessage:result.reply||'O agente selecionou um arquivo autorizado para enviar.',attachment:result.attachment||null,sources:result.knowledgeUsed||[],actions:result.actions||[],meta:[providerNames[result.provider]||result.provider,result.model,result.attachmentId?'Arquivo autorizado selecionado':'',result.actionMode==='preview'||result.actions?.length?'Ações em simulação — nenhuma alteração externa':''].filter(Boolean).join(' · ')});
    if(result.testSession)applyTestSession(id,result.testSession);else if(currentId===id)renderTranscript();
  }catch(error){if(!input.value)input.value=message;showMessage(error.message,true);}finally{testingAgents.delete(id);if(button.isConnected){button.disabled=Boolean(testSessions.get(id)?.closed);button.textContent=dirty?'Salvar e testar':'Enviar teste';}}
}

// Credentials stay in memory only until the server has received the validation request.
let credentialInput,connectionMessage,connectionSubmit,connectionStatus,connectionModel;
let credentialTimer,credentialVersion=0,credentialBusy=false,lastSubmittedToken='';
function buildProviderDialog(){
  providerDialog=make('dialog',undefined,'agent-connection-dialog');providerDialog.id='agent-provider-dialog';providerDialog.setAttribute('aria-labelledby','agent-connections-title');
  const heading=make('div',undefined,'agent-connection-header');const title=make('div');title.append(make('p','CONEXÕES DE IA','eyebrow'),make('h2','Conecte a inteligência certa'));title.querySelector('h2').id='agent-connections-title';const close=action('',()=>providerDialog.close(),'agent-dialog-close');close.append(icon('x'));close.setAttribute('aria-label','Fechar conexões');heading.append(title,close);
  const intro=make('p','Cadastre sua própria chave de API. O CRM valida o acesso e atualiza os modelos disponíveis para a sua conta.','agent-connection-intro');
  const list=make('div',undefined,'agent-provider-choices');list.id='agent-provider-choices';list.setAttribute('role','group');list.setAttribute('aria-label','Escolha um provedor');
  const details=make('div',undefined,'agent-connection-details');details.id='agent-connection-details';connectionStatus=make('div',undefined,'agent-connection-status');connectionStatus.id='agent-connection-status';
  const secretRow=make('div',undefined,'agent-token-row');credentialInput=make('input');credentialInput.type='password';credentialInput.id='agent-provider-token';credentialInput.autocomplete='off';credentialInput.spellcheck=false;credentialInput.placeholder='Cole a chave de API deste provedor';credentialInput.setAttribute('aria-describedby','agent-credential-note');
  const reveal=action('',()=>{const visible=credentialInput.type==='text';credentialInput.type=visible?'password':'text';reveal.setAttribute('aria-pressed',String(!visible));reveal.setAttribute('aria-label',visible?'Mostrar chave':'Ocultar chave');},'agent-token-reveal');reveal.append(icon('shield'));reveal.setAttribute('aria-label','Mostrar chave');reveal.title='Mostrar ou ocultar a chave';reveal.setAttribute('aria-pressed','false');secretRow.append(credentialInput,reveal);
  const label=make('label',undefined,'agent-field');label.append(make('span','Chave de API'),secretRow);
  const note=make('p','Ao colar uma chave, o teste começa automaticamente após uma breve pausa. Ele envia uma solicitação curta ao provedor e pode consumir tokens.','agent-credential-note');note.id='agent-credential-note';
  connectionModel=make('select');connectionModel.id='agent-validation-model';connectionModel.setAttribute('aria-label','Modelo usado no teste de conexão');
  const actions=make('div',undefined,'agent-connection-actions');connectionSubmit=action('Validar conexão',()=>validateConnection(),'primary');const disconnect=action('Remover chave',removeCredential,'agent-delete');disconnect.id='agent-disconnect';actions.append(connectionSubmit,disconnect);
  connectionMessage=make('p',undefined,'agent-validation-feedback');connectionMessage.setAttribute('role','status');connectionMessage.hidden=true;
  const keyLink=make('a','Obter uma chave no painel do provedor','agent-get-key');keyLink.id='agent-get-key';keyLink.target='_blank';keyLink.rel='noopener noreferrer';
  details.append(connectionStatus,label,keyLink,note,field('Modelo para o teste de conexão',connectionModel),actions,connectionMessage);
  const privacy=make('div',undefined,'agent-connection-privacy');privacy.append(pictogram('shield'),make('p','A chave é protegida no servidor e nunca volta para este campo. Envie apenas chaves que você está autorizado a usar.'));
  providerDialog.append(heading,intro,list,details,privacy);document.body.append(providerDialog);
  credentialInput.oninput=()=>{credentialVersion++;lastSubmittedToken='';clearTimeout(credentialTimer);connectionMessage.hidden=true;if(credentialInput.value.trim().length>=10)credentialTimer=setTimeout(()=>validateConnection(),1200);};
  providerDialog.addEventListener('close',()=>{clearTimeout(credentialTimer);credentialVersion++;credentialInput.value='';credentialInput.type='password';lastSubmittedToken='';});
}
function renderProviderChoices(){
  const list=$('agent-provider-choices');list.replaceChildren();
  for(const provider of providers){const button=action('',()=>chooseProvider(provider.id),'agent-provider-choice');button.setAttribute('aria-pressed',String(providerChoice===provider.id));const status=statusFor(provider);button.append(make('span',providerMarks[provider.id]||provider.name?.[0]||'IA','agent-provider-mark'),make('strong',provider.name||providerNames[provider.id]),make('small',status.label));list.append(button);}
}
function chooseProvider(id){
  if(credentialBusy&&id!==providerChoice){showConnectionMessage('Aguarde a validação atual terminar para trocar de provedor.',true);return;}
  providerChoice=id;credentialVersion++;credentialInput.value='';lastSubmittedToken='';clearTimeout(credentialTimer);renderProviderChoices();renderConnectionStatus();
}
function renderConnectionStatus(){
  const provider=providers.find(item=>item.id===providerChoice),status=statusFor(provider);connectionStatus.replaceChildren();connectionStatus.className='agent-connection-status '+status.className;connectionStatus.append(make('span',undefined,'agent-status-dot'),make('strong',status.label));
  if(provider?.validatedAt)connectionStatus.append(make('small','Último teste: '+formattedDate(provider.validatedAt)));
  if(provider?.lastError)connectionStatus.append(make('p',provider.lastError));
  connectionModel.replaceChildren();for(const model of provider?.models||[]){const option=make('option',`${model.name||model.id} · ${model.costLabel||'Custo variável'}`);option.value=model.id;connectionModel.append(option);}
  if(!connectionModel.options.length){const option=make('option','Usar modelo econômico disponível na conta');option.value='';connectionModel.append(option);}
  const selected=draft?.provider===providerChoice?draft.model:provider?.model;connectionModel.value=selected||connectionModel.options[0]?.value||'';
  if(!connectionModel.value&&connectionModel.options.length)connectionModel.selectedIndex=0;
  $('agent-disconnect').disabled=!provider?.configured||credentialBusy;
  $('agent-get-key').href={openai:'https://platform.openai.com/api-keys',claude:'https://console.anthropic.com/settings/keys',gemini:'https://aistudio.google.com/apikey'}[providerChoice];
  connectionSubmit.textContent=credentialBusy?'Validando acesso…':provider?.configured?'Testar novamente':'Validar conexão';connectionSubmit.disabled=credentialBusy;
  credentialInput.placeholder=provider?.configured?'Cole uma nova chave para substituir a atual':'Cole a chave de API deste provedor';
}
function showConnectionMessage(message,error=false){connectionMessage.hidden=!message;connectionMessage.textContent=message;connectionMessage.dataset.error=String(error);}
async function validateConnection(){
  clearTimeout(credentialTimer);if(credentialBusy)return;
  const token=credentialInput.value.trim(),id=providerChoice,version=credentialVersion;
  const current=providers.find(item=>item.id===id);
  if(!token&&!current?.configured)return showConnectionMessage('Cole a chave de API para validar a conexão.',true);
  if(token&&token===lastSubmittedToken)return;
  credentialBusy=true;$('agent-disconnect').disabled=true;connectionSubmit.disabled=true;connectionSubmit.textContent='Validando acesso…';showConnectionMessage('Verificando a chave, os modelos e uma solicitação curta de teste…');
  try{
    const model=connectionModel.value;const result=token?await api('/ai/providers/'+id,'PUT',{token}):await api('/ai/providers/'+id+'/test','POST',model?{model}:{});
    providers=providers.map(provider=>provider.id===id?result:provider);
    if(version===credentialVersion&&providerChoice===id){credentialInput.value='';lastSubmittedToken='';showConnectionMessage('Conexão validada. O catálogo de modelos foi atualizado.');}
    renderProviderChoices();renderOverview();if(draft&&$('agent-provider')){const currentModel=$('agent-model').value;populateModels(currentModel);updateReadiness();}
  }catch(error){if(version===credentialVersion&&providerChoice===id)showConnectionMessage(error.message,true);try{providers=await api('/ai/providers');renderProviderChoices();renderOverview();}catch{}}
  finally{
    credentialBusy=false;renderConnectionStatus();
    if(version!==credentialVersion&&credentialInput.value.trim().length>=10)credentialTimer=setTimeout(()=>validateConnection(),500);
  }
}
async function removeCredential(){
  if(credentialBusy)return showConnectionMessage('Aguarde o teste atual terminar antes de remover a chave.',true);
  const id=providerChoice;if(!confirm('Remover a chave deste provedor? Os agentes que a utilizam precisarão de uma conexão válida para responder.'))return;
  try{await api('/ai/providers/'+id,'DELETE');providers=await api('/ai/providers');credentialInput.value='';renderProviderChoices();renderConnectionStatus();renderOverview();if(draft){populateModels($('agent-model').value);updateReadiness();}showConnectionMessage('Chave removida desta instalação.');}catch(error){showConnectionMessage(error.message,true);}
}
async function openConnections(id){
  init();try{providers=await api('/ai/providers');}catch(error){showMessage(error.message,true);return;}
  providerChoice=id||draft?.provider||providers[0]?.id||'openai';credentialInput.value='';credentialInput.type='password';lastSubmittedToken='';connectionMessage.hidden=true;renderProviderChoices();renderConnectionStatus();providerDialog.showModal();
}
export async function openAgentStudio(){
  init();previousSection=$('section-name')?.textContent||previousSection;root.hidden=false;document.body.classList.add('agent-studio-open');document.dispatchEvent(new CustomEvent('crm:workspace-open',{detail:{id:'agents-workspace',title:'Agentes de IA'}}));if($('section-name'))$('section-name').textContent='Agentes de IA';
  for(const item of document.querySelectorAll('.nav-item'))item.setAttribute('aria-current',item.id==='nav-ai'?'page':'false');
  const request=++opening;root.setAttribute('aria-busy','true');showMessage();
  try{
    const [freshAgents,freshProviders,saved]=await Promise.all([api('/ai/agents'),api('/ai/providers'),api('/quick-replies')]);
    await loadActions();if(request!==opening)return;
    agents=freshAgents;providers=freshProviders;quickReplies=Array.isArray(saved)?saved:saved.replies;renderOverview();renderRail();
    if(dirty&&draft){renderRail();return;}
    currentId=agents.some(item=>item.id===currentId)?currentId:agents[0]?.id||'';renderRail();if(currentId)await loadAgent(currentId);else renderEmpty();
  }catch(error){showMessage(error.message,true);if(!draft)renderEmpty();}
  finally{if(request===opening)root.removeAttribute('aria-busy');}
}
export function closeAgentStudio(){
  if(!root||root.hidden)return;root.hidden=true;document.body.classList.remove('agent-studio-open');if($('section-name'))$('section-name').textContent=previousSection||'Caixa de entrada';
}
window.openAgentStudio=openAgentStudio;window.closeAgentStudio=closeAgentStudio;window.openAiConnections=openConnections;
window.addEventListener('crm:open-agents',()=>openAgentStudio());

document.addEventListener("crm:permissions-changed",()=>{if(actionDialog?.open)actionDialog.close();if(!root?.hidden)void loadActions().then(renderActionChoices);});

document.addEventListener('crm:calendar-ai-actions-created',async()=>{await loadActions();renderActionChoices();});
