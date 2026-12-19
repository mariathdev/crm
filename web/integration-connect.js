import { icon } from './icons.js';

const providerNames = { google:'Google', microsoft:'Microsoft', meta:'Meta' };
const serviceInfo = {
  email:{name:'E-mails',icon:'mail',text:'Leia o histórico e envie e-mails pela sua conta.',permission:'email.manage'},
  calendar:{name:'Agenda',icon:'calendar',text:'Consulte compromissos e marque reuniões no CRM.',permission:'calendar.manage'},
  ads:{name:'Conversões de anúncios',icon:'trend',text:'Devolva as vendas ganhas à conta de tráfego escolhida.',permission:'ads.manage'},
  actions:{name:'Agenda nos agentes',icon:'calendar',text:'Permita à IA consultar horários e agendar usando uma agenda conectada.',permission:'ai.manage'}
};
const statusInfo = {
  connected:['Autorização conectada','green'],active:['Autorização conectada','green'],ready:['Autorização conectada','green'],
  expired:['Renovar autorização','amber'],reconnect_required:['Renovar autorização','amber'],needs_reauthorization:['Renovar autorização','amber'],reauthorize:['Renovar autorização','amber'],
  revoked:['Acesso removido','red'],error:['Revisar autorização','red'],failed:['Revisar autorização','red'],disconnected:['Desconectada','neutral']
};
const state = {providers:[],accounts:[],validation:false,calendarCatalog:false,canManageApps:false,epoch:0};
let root,content,feedback,actions,user,serial=0,refreshTimer,updateTimer,initialIntent;
const dialogs = new Set();
const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;};
const button=(label,fn,cls='ic-button ic-secondary')=>{const node=el('button',label,cls);node.type='button';node.onclick=fn;return node;};
const action=(label,name,fn,cls)=>{const node=button('',fn,cls);node.append(icon(name),document.createTextNode(label));return node;};
const input=(type='text',value='',placeholder='')=>{const node=el('input');node.type=type;node.value=value??'';node.placeholder=placeholder;return node;};
const field=(label,control,help)=>{const node=el('div',undefined,'ic-field'),caption=el('label',label);control.id||='ic-field-'+(++serial);caption.htmlFor=control.id;node.append(caption,control);if(help){const text=el('small',help);text.id=control.id+'-help';control.setAttribute('aria-describedby',text.id);node.append(text);}return node;};
const badge=(label,tone='neutral')=>{const node=el('span',label,'ic-badge');node.dataset.tone=tone;return node;};
const info=(node,text='',error=false)=>{node.textContent=text;node.hidden=!text;node.dataset.error=String(error);};
const report=(text='',error=false)=>info(feedback,text,error);
const list=(value,key)=>Array.isArray(value)?value:Array.isArray(value?.[key])?value[key]:[];
const unwrap=(value,key)=>value?.[key]??value;
const can=permission=>Boolean(window.crmAccess?.can?.(permission)??user?.permissions?.includes(permission));
const canView=()=>can('integrations.view')||can('integrations.manage');
const canManage=()=>can('integrations.manage');
const canService=service=>canManage()&&(!serviceInfo[service]?.permission||can(serviceInfo[service].permission))&&(service!=='actions'||can('calendar.manage'));
const providerServices=provider=>list(provider.services||provider.capabilities).filter(service=>serviceInfo[service]&&!(provider.id==='meta'&&service==='actions'));
const accountServices=account=>list(account.services||account.capabilities).filter(service=>serviceInfo[service]&&!(account.provider==='meta'&&service==='actions'));
const providerFor=id=>state.providers.find(provider=>provider.id===id);
const providerName=id=>providerFor(id)?.name||providerNames[id]||'Aplicativo';
const accountName=account=>account.name||account.label||account.email||providerName(account.provider);
const setBusy=(node,value)=>{node.disabled=value;node.setAttribute('aria-busy',String(value));};
const note=(text,name='shield')=>{const node=el('div',undefined,'ic-note');node.append(icon(name),el('p',text));return node;};
const providerSymbol=id=>{const node=el('span',id==='google'?'G':id==='microsoft'?'M':id==='meta'?'M':'','ic-provider-symbol');node.dataset.provider=id;node.setAttribute('aria-hidden','true');return node;};
async function session(){user=window.crmAccess?.user?.()||window.crmSessionUser?.()||await window.crmSessionReady;if(!user)throw new Error('Entre novamente para continuar.');return user;}
async function api(path,method='GET',body,signal){const response=await fetch('/api/integration-oauth'+path,{method,cache:'no-store',credentials:'same-origin',signal,...(body!==undefined?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});const result=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(result.error||'Não foi possível concluir a conexão. Tente novamente.');error.status=response.status;throw error;}return result;}
function ensurePanel(){
  if(root)return;root=el('section',undefined,'ic-workspace');root.id='integration-connect-workspace';root.hidden=true;root.setAttribute('aria-labelledby','ic-title');
  const heading=el('header',undefined,'ic-page-header'),copy=el('div'),title=el('h1','Conexões de aplicativos');title.id='ic-title';copy.append(title);actions=el('div',undefined,'ic-header-actions');heading.append(copy,actions);
  feedback=el('p',undefined,'ic-feedback');feedback.hidden=true;feedback.setAttribute('role','status');content=el('div',undefined,'ic-content');root.append(heading,feedback,content);(document.querySelector('.workspace')||document.body).append(root);
}
export async function openIntegrationConnectCenter(intent={}){
  await session();if(!canView())return;ensurePanel();initialIntent=intent;root.hidden=false;document.dispatchEvent(new CustomEvent('crm:workspace-open',{detail:{id:root.id,title:'Conexões de aplicativos'}}));await refresh();clearInterval(refreshTimer);refreshTimer=setInterval(()=>{if(!root.hidden&&!document.hidden&&!dialogs.size)void refresh(true);},60000);
  if(intent.accountId){const account=state.accounts.find(account=>account.id===intent.accountId);if(account&&!account.validation&&canManage())void resourcesDialog(account,intent.service);}
  else if(intent.provider){const provider=providerFor(intent.provider);if(provider&&canManage())connectDialog(provider,intent.service);}
}
export function closeIntegrationConnectCenter(){if(root)root.hidden=true;clearInterval(refreshTimer);}
async function refresh(silent=false){
  if(!root||!canView())return;const epoch=++state.epoch;if(!silent){content.setAttribute('aria-busy','true');report();}
  try{const data=await api('');if(epoch!==state.epoch)return;state.providers=list(data,'providers');state.accounts=list(data,'accounts');state.validation=data.validation===true;state.calendarCatalog=data.calendarCatalog===true;state.canManageApps=data.canManageApps===true;render();}
  catch(error){if(epoch===state.epoch){if(error.status===401||error.status===403){state.accounts=[];state.providers=[];state.canManageApps=false;render();}report(error.message,true);if(!content.childElementCount){const empty=el('section',undefined,'ic-panel ic-empty');if(error.status===409)empty.append(icon('plug'),el('h2','Conexões indisponíveis neste perfil.'),el('p','Este ambiente de demonstração não permite conectar aplicativos.'));else empty.append(icon('plug'),el('h2','As conexões ainda não carregaram.'),el('p','Tente novamente para consultar suas contas autorizadas.'),button('Tentar novamente',()=>refresh()));content.append(empty);}}}
  finally{if(epoch===state.epoch)content.removeAttribute('aria-busy');}
}
function render(){
  const focused = document.activeElement;
  const focusedAccount = focused.closest('[data-account-id]')?.dataset.accountId;
  const focusedProvider = focused.dataset.provider;
  const focusedAction = focused.textContent;
  const headerFocused = actions.contains(focused);
  const previousAdvanced = content.querySelector('.ic-advanced-links');
  const advancedFocused = previousAdvanced?.contains(focused);
  actions.replaceChildren(action('Atualizar','arrowUp',()=>refresh(),'ic-button ic-secondary'));if(state.canManageApps)actions.append(action('Administração Follow Leadz','settings',()=>appSettingsDialog(),'ic-button ic-secondary'));
  if (headerFocused) [...actions.children].find(control=>control.textContent===focusedAction)?.focus({preventScroll:true});
  const previousGuide = content.querySelector('.ic-guide');
  const guideHadFocus = previousGuide?.contains(document.activeElement);
  content.replaceChildren();
  if(state.validation){renderValidationAccounts();return;}
  const section=el('section',undefined,'ic-section'),heading=el('div',undefined,'ic-section-heading');
  heading.append(el('h2','Provedores'));section.append(heading);
  const cards=el('div',undefined,'ic-provider-grid');
  for(const provider of state.providers) cards.append(providerCard(provider));
  if(!state.providers.length){
    const empty=el('div',undefined,'ic-panel ic-empty');
    empty.append(el('h3','Nenhum provedor disponível'),el('p',state.canManageApps
      ? 'Abra a administração para preparar um aplicativo.'
      : 'A administração do CRM libera os provedores para esta empresa.'));
    cards.append(empty);
  }
  section.append(cards);content.append(section);
  const guide = el('details', undefined, 'ic-guide');
  guide.open = Boolean(previousGuide?.open);
  const journey = el('div', undefined, 'ic-journey');
  for (const [step, title, text] of [
    ['1', 'Escolha o serviço', 'E-mail, agenda, anúncios ou uma ação de integração.'],
    ['2', 'Autorize na sua conta', 'A permissão é confirmada na página do próprio provedor.'],
    ['3', 'Selecione os recursos', 'Escolha o que o CRM pode usar nesta empresa.'],
  ]) {
    const item = el('article');
    const copy = el('div');
    copy.append(el('strong', title), el('p', text));
    item.append(el('span', step, 'ic-step'), copy);
    journey.append(item);
  }
  const guideTitle = el('summary', 'Como conectar uma conta');
  guide.append(guideTitle, journey);
  if(state.accounts.length || state.providers.length) renderAccounts();
  content.append(guide);
  if (guideHadFocus) guideTitle.focus({ preventScroll: true });
  renderAdvanced();
  const advanced=content.querySelector('.ic-advanced-links');
  advanced.open=Boolean(previousAdvanced?.open);
  if(advancedFocused) {
    const replacement=[...advanced.querySelectorAll('summary,button')].find(node=>node.textContent===focusedAction);
    (replacement||advanced.querySelector('summary')).focus({preventScroll:true});
  } else if(focusedAccount || focusedProvider){
    const controls=[...content.querySelectorAll('button')];
    controls.find(node=>focusedAccount
      ? node.closest('[data-account-id]')?.dataset.accountId===focusedAccount && node.textContent===focusedAction
      : node.dataset.provider===focusedProvider)?.focus({preventScroll:true});
  }
}
function providerCard(provider){
  const card=el('article',undefined,'ic-panel ic-provider-card'),top=el('div',undefined,'ic-provider-top');top.append(providerSymbol(provider.id),badge(provider.configured?'Pronto para autorizar':'Preparação necessária',provider.configured?'green':'neutral'));card.append(top,el('h3',provider.name||providerNames[provider.id]));const services=providerServices(provider),names=services.map(service=>serviceInfo[service].name);card.append(el('p',provider.description||names.join(', ')+', com autorização da sua conta.','ic-provider-description'));
  const capabilities=el('ul',undefined,'ic-capabilities');for(const service of services){const row=el('li');row.append(icon(serviceInfo[service].icon),el('span',serviceInfo[service].name));capabilities.append(row);}card.append(capabilities);
  const count=state.accounts.filter(account=>account.provider===provider.id).length;card.append(el('small',count?`${count} conta${count===1?' autorizada':'s autorizadas'} nesta empresa`:'Nenhuma conta autorizada nesta empresa','ic-muted'));
  const controls=el('div',undefined,'ic-provider-actions');if(canManage()&&services.some(canService)){const connect=button(provider.configured?'Conectar '+(provider.name||providerNames[provider.id]):state.canManageApps?'Preparar conexão':'Aguardando o responsável',()=>provider.configured?connectDialog(provider,initialIntent?.service):state.canManageApps?appSettingsDialog(provider.id):undefined,'ic-button '+(provider.configured?'ic-primary':'ic-secondary'));connect.dataset.provider=provider.id;connect.disabled=!provider.configured&&!state.canManageApps;controls.append(connect);}else controls.append(el('p','Seu acesso permite acompanhar as conexões liberadas.','ic-muted'));card.append(controls);return card;
}
function linkedItems(account){
  const links=account.links||{},items=[],seen=new Set();
  const add=(service,row,fallback)=>{const name=row?.name||fallback,id=row?.id||row?.calendarId||row?.remoteId||name,key=service+':'+id;if(!name||seen.has(key))return;seen.add(key);items.push({service,name});};
  if(links.emailAccountId)add('email',{id:links.emailAccountId},account.email||'Caixa de e-mail');
  if(links.email)add('email',links.email,account.email||'Caixa de e-mail');
  for(const row of list(links.calendar||links.calendars))add('calendar',row,'Agenda conectada');
  for(const row of list(links.ads))add('ads',row,'Conta de anúncios');
  for(const row of list(links.actions))add('actions',row,'Ação autorizada');
  for(const row of list(account.resources))if(row.id||row.connected||row.active||row.localId)add(row.service||row.kind,row,'Recurso conectado');
  return items;
}
function renderValidationAccounts(){
  const section=el('section',undefined,'ic-section');
  section.append(el('h2','Autorizações de validação'));
  if(!state.accounts.length) section.append(note('Nenhuma autorização de validação disponível.'));
  for(const account of state.accounts){
    const card=el('article',undefined,'ic-panel ic-account-card'),active=account.status==='authorized';
    card.dataset.accountId=account.id;
    card.append(el('h3',providerName(account.provider)+' · Agenda'),
      badge(active?'Autorização de validação disponível':'Nova autorização necessária',active?'green':'amber'));
    if(active&&state.calendarCatalog&&canService('calendar')) {
      card.append(button('Consultar agendas',()=>validationCalendars(account),'ic-button ic-secondary'));
    }
    section.append(card);
  }
  content.append(section);
}
async function validationCalendars(account){
  const dialog=modal('Agendas autorizadas','Consulta da conta de validação.');
  const status=el('p','Consultando agendas…','ic-feedback');
  status.setAttribute('role','status');
  dialog.append(status);
  const cancellation=new AbortController();
  dialog.addEventListener('close',()=>cancellation.abort(),{once:true});
  dialog.showModal();
  try{
    const data=await api('/accounts/'+encodeURIComponent(account.id)+'/resources?service=calendar','GET',undefined,cancellation.signal);
    if(!dialog.open)return;
    const resources=list(data,'resources'), results=el('ul',undefined,'ic-linked-resources');
    for(const resource of resources){
      const row=el('li');
      row.append(icon('calendar'),el('span',resource.name),badge(resource.timezone));
      results.append(row);
    }
    if(results.children.length){status.hidden=true;dialog.append(results);}
    else info(status,'Nenhuma agenda disponível nesta conta.');
  }catch(error){
    if(dialog.open)info(status,error.message,true);
  }
}
function renderAccounts(){
  const section=el('section',undefined,'ic-section');
  section.append(el('h2','Contas autorizadas'));
  if(!state.accounts.length){
    section.append(note('Nenhuma conta autorizada nesta empresa.'));
    content.append(section);
    return;
  }
  const grid=el('div',undefined,'ic-account-grid');
  for(const account of state.accounts){
    const card=el('article',undefined,'ic-panel ic-account-card');
    card.dataset.accountId=account.id;
    const top=el('div',undefined,'ic-account-top'),copy=el('div');
    copy.append(el('h3',accountName(account)),el('p',account.email||providerName(account.provider)));
    const status=statusInfo[account.status] || (account.status==='authorized'
      ? ['Autorização conectada','green'] : ['Autorização disponível','neutral']);
    const renew=['amber','red'].includes(status[1]) || account.status==='disconnected';
    top.append(providerSymbol(account.provider),copy,badge(...status));
    card.append(top);
    const authorized=accountServices(account),chips=el('div',undefined,'ic-authorized-services');
    for(const service of authorized) chips.append(badge(serviceInfo[service].name,'blue'));
    card.append(chips);
    const linked=linkedItems(account);
    if(linked.length){
      const resources=el('ul',undefined,'ic-linked-resources');
      resources.setAttribute('aria-label','Recursos vinculados');
      for(const item of linked){
        const row=el('li');
        row.append(icon(serviceInfo[item.service]?.icon||'check'),el('span',item.name),
          renew ? badge('Autorização pendente') : badge('Ativo no CRM','green'));
        resources.append(row);
      }
      card.append(resources);
    } else {
      card.append(note(renew?'Renove a autorização para voltar a usar os recursos.':'Nenhum recurso ativado no CRM.','plug'));
    }
    if(canManage()){
      const controls=el('div',undefined,'ic-account-actions');
      if(providerFor(account.provider))
        controls.append(button(renew?'Renovar autorização':'Atualizar permissões',()=>connectDialog(providerFor(account.provider),authorized),renew?'ic-button ic-primary':'ic-button ic-secondary'));
      if(authorized.some(canService)){
        const choose=button('Escolher recursos',()=>resourcesDialog(account,initialIntent?.service),renew?'ic-button ic-secondary':'ic-button ic-primary');
        if(renew) controls.append(choose);
        else controls.prepend(choose);
      }
      controls.append(button('Desconectar',()=>disconnectDialog(account),'ic-text-button ic-danger'));
      card.append(controls);
    }
    grid.append(card);
  }
  section.append(grid);
  content.append(section);
}
function renderAdvanced(){
  const section=el('details',undefined,'ic-panel ic-advanced-links');section.append(el('summary','Outros provedores e conexões avançadas'));const body=el('div',undefined,'ic-advanced-body');body.append(el('p','Servidores próprios e aplicativos sem autorização compatível continuam disponíveis pelas conexões avançadas.'));
  for(const [label,text,name,fn,permission]of [['E-mail por IMAP / SMTP','Use seu servidor próprio ou uma senha de aplicativo.','mail',()=>window.openEmailCenter?.(),'email.view'],['Agenda por API ou iCalendar','Importe um calendário ou use uma integração própria.','calendar',()=>window.openCalendarCenter?.(),'calendar.view'],['Outra plataforma de tráfego','Use o contrato de conversões de um conector HTTPS.','trend',()=>window.openAdsConversionsCenter?.(),'ads.view'],['Ações externas dos agentes','Configure apenas as ações e os dados permitidos para cada agente.','plug',()=>window.openAgentStudio?.(),'ai.view']]){if(!can(permission)&&!(permission==='ads.view'&&can('ads.manage')))continue;const link=button('',()=>{closeIntegrationConnectCenter();document.dispatchEvent(new Event('crm:exit-studios'));fn();},'ic-advanced-link');link.append(icon(name),el('div'));link.lastChild.append(el('strong',label),el('span',text));link.append(el('span','→'));body.append(link);}section.append(body);content.append(section);
}
function modal(title,copy,cls=''){
  const dialog=el('dialog',undefined,'ic-dialog '+cls),heading=el('header',undefined,'ic-dialog-header'),text=el('div'),h2=el('h2',title);h2.id='ic-dialog-'+(++serial);text.append(h2);if(copy)text.append(el('p',copy));const close=action('','x',()=>dialog.close(),'ic-icon-button');close.setAttribute('aria-label','Fechar');heading.append(text,close);dialog.append(heading);dialog.setAttribute('aria-labelledby',h2.id);document.body.append(dialog);dialogs.add(dialog);dialog.addEventListener('close',()=>{for(const control of dialog.querySelectorAll('input[type=password]'))control.value='';dialogs.delete(dialog);dialog.remove();});return dialog;
}
function formFooter(dialog,form,label){const footer=el('footer',undefined,'ic-dialog-footer'),status=el('p',undefined,'ic-feedback');status.hidden=true;status.setAttribute('role','status');const controls=el('div',undefined,'ic-form-actions'),save=button(label,undefined,'ic-button ic-primary');save.type='submit';save.setAttribute('form',form.id);controls.append(button('Cancelar',()=>dialog.close(),'ic-button ic-secondary'),save);footer.append(status,controls);dialog.append(footer);return {save,status};}
function check(label,description,checked=false){const wrap=el('label',undefined,'ic-check'),control=input('checkbox');control.checked=checked;const text=el('span');text.append(el('strong',label));if(description)text.append(el('small',description));wrap.append(control,text);return{wrap,control};}
function safeAuthorizationUrl(value,provider){try{const url=new URL(value);const allowed={google:['accounts.google.com'],microsoft:['login.microsoftonline.com'],meta:['www.facebook.com','facebook.com']};return url.protocol==='https:'&&!url.username&&!url.password&&allowed[provider]?.includes(url.hostname)?url.href:null;}catch{return null;}}
function connectDialog(provider,preferredService){
  if(!provider||!canManage())return;if(!provider.configured){if(state.canManageApps)appSettingsDialog(provider.id);else report('O responsável pelo CRM precisa preparar este aplicativo antes da autorização.',true);return;}
  const dialog=modal('Conecte sua conta '+(provider.name||providerNames[provider.id])+'.','Escolha o que deseja autorizar. Você confirmará as permissões na página oficial do provedor.','ic-authorize-dialog'),form=el('form',undefined,'ic-form');form.id='ic-authorize-form';const choices=[],preferred=Array.isArray(preferredService)?preferredService:preferredService?[preferredService]:null;
  for(const service of providerServices(provider).filter(canService)){const row=check(serviceInfo[service].name,serviceInfo[service].text,preferred?preferred.includes(service):service==='email'||service==='calendar');row.control.dataset.service=service;choices.push(row.control);form.append(row.wrap);}if(choices.length&&!choices.some(control=>control.checked))choices[0].checked=true;
  const scopeText=provider.permissionNote||'O CRM guarda a autorização de forma protegida. Sua senha é digitada somente na página do provedor.';form.append(note(scopeText));dialog.append(form);const {save,status}=formFooter(dialog,form,'Continuar com '+(provider.name||providerNames[provider.id]));save.disabled=!choices.length;
  form.onsubmit=async event=>{event.preventDefault();const services=choices.filter(control=>control.checked).map(control=>control.dataset.service);if(!services.length){info(status,'Selecione pelo menos um serviço para continuar.',true);return;}setBusy(save,true);try{const result=await api('/authorize','POST',{provider:provider.id,services}),url=safeAuthorizationUrl(result.authorizationUrl||result.url,provider.id);if(!url)throw new Error('O provedor não devolveu um endereço de autorização válido. Tente novamente.');info(status,'Abrindo a página de autorização…');location.assign(url);}catch(error){info(status,error.message,true);setBusy(save,false);}};dialog.showModal();
}
function appSettingsDialog(providerId){
  if(!state.canManageApps)return;const selected=providerFor(providerId)||state.providers[0];if(!selected)return;const dialog=modal('Administração dos provedores Follow Leadz','Este cadastro é compartilhado por todas as empresas desta instalação. Somente a administração da Follow Leadz pode alterá-lo. Cada empresa mantém suas próprias autorizações.','ic-app-settings-dialog');const tabs=el('div',undefined,'ic-provider-tabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label','Aplicativo do provedor');const body=el('div',undefined,'ic-app-settings-body');dialog.append(tabs,body);let selectedId=selected.id,epoch=0;
  const load=async id=>{selectedId=id;const current=++epoch;for(const node of tabs.children)node.setAttribute('aria-pressed',String(node.dataset.provider===id));body.replaceChildren(el('p','Consultando a configuração…','ic-muted'));try{const value=await api('/apps/'+encodeURIComponent(id));if(current!==epoch||!dialog.open)return;renderConfig(id,unwrap(value,'app'));}catch(error){if(current===epoch)body.replaceChildren(note(error.message));}};
  for(const provider of state.providers){const tab=button(provider.name||providerNames[provider.id],()=>load(provider.id),'ic-provider-tab');tab.dataset.provider=provider.id;tabs.append(tab);}dialog.showModal();void load(selectedId);
  function renderConfig(id,config={}){body.replaceChildren();const provider=providerFor(id),form=el('form',undefined,'ic-form');form.id='ic-app-config-form';const publicBase=input('url',config.publicBaseUrl||'','https://crm.followleadz.com.br');publicBase.required=true;const clientId=input('text',config.clientId||'','Identificador cadastrado no provedor');clientId.required=true;clientId.maxLength=500;const secret=input('password','',config.clientSecretConfigured||config.secretConfigured?'Já configurado · deixe vazio para preservar':'Informe o segredo do aplicativo');secret.autocomplete='new-password';secret.required=!(config.clientSecretConfigured||config.secretConfigured);const grid=el('div',undefined,'ic-form-grid');grid.append(field('Endereço público HTTPS do CRM *',publicBase,'Use o domínio desta instalação, cadastrado também no provedor.'),field(id==='meta'?'App ID *':'Client ID *',clientId,'Ao trocar o aplicativo, informe também o novo segredo.'),field(id==='meta'?'App secret *':'Client secret *',secret,'Esse valor é protegido e não é devolvido ao navegador.'));let developer,developerSection;if(id==='google'){developer=input('password','',config.developerTokenConfigured?'Já configurado · deixe vazio para preservar':'Developer token autorizado');developer.autocomplete='new-password';developer.maxLength=8192;const advanced=el('details',undefined,'ic-admin-requirements');advanced.append(el('summary','Listar contas e ações Google Ads automaticamente (opcional)'),field('Developer token Google Ads',developer,'Configurado uma vez pelo responsável. Permite consultar o catálogo de contas e ações. Não é necessário para enviar pelo Data Manager.'),el('p','Depois de liberar esta opção, contas Google já conectadas precisam autorizar novamente o acesso aos anúncios.'));developerSection=advanced;}let tenant;if(id==='microsoft'){tenant=input('text',config.tenantId||'common','common');grid.append(field('Diretório Microsoft',tenant,'Use common para contas autorizadas de diferentes organizações, conforme o cadastro do aplicativo.'));}form.append(grid);if(developerSection)form.append(developerSection);
    const redirect=el('div',undefined,'ic-redirect-box');redirect.append(el('strong','URL de retorno do OAuth'));const code=el('code',config.redirectUri||provider.redirectUri||'O endereço de retorno aparecerá depois de salvar o domínio público.');redirect.append(code);if(config.redirectUri||provider.redirectUri){const copy=button('Copiar URL',async()=>{try{await navigator.clipboard.writeText(code.textContent);copy.textContent='Copiada';}catch{code.focus();}},'ic-text-button');redirect.append(copy);}form.append(redirect);const consoleUrls={google:'https://console.cloud.google.com/apis/credentials',microsoft:'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',meta:'https://developers.facebook.com/apps/'};if(consoleUrls[id]){const link=el('a','Abrir cadastro do aplicativo no '+(provider.name||providerNames[id]),'ic-provider-console');link.href=consoleUrls[id];link.target='_blank';link.rel='noopener noreferrer';form.append(link);}const requirements=typeof provider.requirements==='string'?[provider.requirements]:list(provider.requirements);if(requirements.length){const details=el('details',undefined,'ic-admin-requirements');details.append(el('summary','Cadastro e permissões no provedor'));const ul=el('ul');for(const requirement of requirements)ul.append(el('li',typeof requirement==='string'?requirement.text||requirement:requirement.description||requirement.name||'Confira a configuração no provedor.'));details.append(ul);form.append(details);}form.append(note('Cadastrar um client ID não publica nem homologa o aplicativo no provedor. O domínio e as permissões precisam estar liberados na conta responsável.'));
    const status=el('p',undefined,'ic-feedback');status.hidden=true;status.setAttribute('role','status');const controls=el('div',undefined,'ic-form-actions'),save=button('Salvar configuração',undefined,'ic-button ic-primary');save.type='submit';controls.append(button('Fechar',()=>dialog.close(),'ic-button ic-secondary'),save);form.append(status,controls);body.append(form);form.onsubmit=async event=>{event.preventDefault();if(!form.reportValidity())return;setBusy(save,true);try{const payload={clientId:clientId.value.trim(),publicBaseUrl:publicBase.value.trim(),...(secret.value?{clientSecret:secret.value}:{}),...(developer?.value?{developerToken:developer.value}:{}),...(tenant?{tenantId:tenant.value.trim()}: {})};const result=await api('/apps/'+encodeURIComponent(id),'PUT',payload);secret.value='';if(developer)developer.value='';await refresh(true);renderConfig(id,unwrap(result,'app'));const notice=body.querySelector('.ic-feedback');info(notice,'Configuração salva. O provedor ainda precisa permitir o uso e a autorização das contas.');}catch(error){info(status,error.message,true);}finally{if(save.isConnected)setBusy(save,false);}};
  }
}
async function resourcesDialog(account,preferredService){
  if(!canManage())return;const services=accountServices(account).filter(canService);if(services.includes('actions')&&account.provider!=='meta'&&canService('calendar')&&!services.includes('calendar'))services.unshift('calendar');const dialog=modal('Escolha o que entra no CRM.','A autorização pertence à conta. Ative somente os recursos que deseja usar nesta empresa.','ic-resources-dialog'),tabs=el('div',undefined,'ic-provider-tabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label','Recursos da conta');const body=el('div',undefined,'ic-resource-body');dialog.append(tabs,body);let selected=services.includes(preferredService)?preferredService:services[0],epoch=0;
  const load=async service=>{selected=service;const current=++epoch;for(const node of tabs.children)node.setAttribute('aria-pressed',String(node.dataset.service===service));body.replaceChildren(el('p','Consultando os recursos autorizados…','ic-muted'));try{const raw=await api('/accounts/'+encodeURIComponent(account.id)+'/resources?service='+encodeURIComponent(service));if(current!==epoch||!dialog.open)return;renderResources(service,raw);}catch(error){if(current===epoch)body.replaceChildren(note(error.message),button('Tentar novamente',()=>load(service)));}};
  for(const service of services){const tab=button(serviceInfo[service].name,()=>load(service),'ic-provider-tab');tab.dataset.service=service;tabs.append(tab);}dialog.showModal();if(selected)await load(selected);else body.append(note('Sua função não permite ativar os serviços desta autorização.'));
  function renderResources(service,raw){body.replaceChildren();if(service==='actions'){
      const section=el('div',undefined,'ic-form');section.append(note(account.provider==='meta'?'A autorização de anúncios não libera operações genéricas à IA. Configure os destinos e as ações externas permitidas nas áreas correspondentes.':'Use uma agenda do CRM para a IA consultar horários e agendar. A autorização da conta é aproveitada pela agenda, sem expor tokens ao agente.','shield'));
      if(account.provider!=='meta'){
        if(canService('calendar'))section.append(button('Escolher agenda desta conta',()=>load('calendar'),'ic-button ic-primary'));
        if(window.openCalendarAiActions&&can('ai.manage'))section.append(button('Usar uma agenda na IA',()=>{dialog.close();window.openCalendarAiActions();},'ic-button ic-secondary'));
        else section.append(el('p','Abra Agentes de IA para configurar ações nas agendas conectadas.','ic-muted'));
      }else section.append(button('Abrir ações dos agentes',()=>{dialog.close();closeIntegrationConnectCenter();window.openAgentStudio?.();},'ic-button ic-secondary'));
      body.append(section);return;
    }const resources=list(raw,'resources'),manualGoogle=service==='ads'&&account.provider==='google'&&raw.requiresConfiguration===true,googleCatalog=service==='ads'&&account.provider==='google'&&resources.length>0&&resources.every(resource=>resource.customerId&&resource.conversionActionId),form=el('form',undefined,'ic-form');form.id='ic-resource-form';const intro=el('div',undefined,'ic-resource-intro');intro.append(providerSymbol(account.provider),el('div'));intro.lastChild.append(el('strong',accountName(account)),el('small',serviceInfo[service].name));form.append(intro);const choices=[];
    for(const resource of resources){const row=check(resource.name||resource.email||resource.id,[resource.email,resource.timezone,resource.description,resource.writable===false?'Somente leitura':null].filter(Boolean).join(' · '));row.wrap.classList.add('ic-resource-choice');row.control.dataset.resourceId=String(resource.id);row.control.disabled=resource.connectable===false||resource.connected===true;row.control.checked=resource.connected===true;choices.push({resource,control:row.control});if(resource.connected)row.wrap.append(badge('Já ativo no CRM','green'));form.append(row.wrap);}
    if(!resources.length&&!manualGoogle){const empty=el('div',undefined,'ic-resource-empty');empty.append(icon(serviceInfo[service].icon),el('h3','Nenhum recurso disponível'),el('p',raw.message||'Confira as permissões e o acesso desta conta no provedor.'));form.append(empty);}let customerId,connectionName,conversionAction,currency;if(manualGoogle){customerId=input('text','','1234567890');customerId.required=true;customerId.pattern='[0-9]{10}';customerId.maxLength=14;customerId.inputMode='numeric';customerId.oninput=()=>{customerId.value=customerId.value.replace(/[-\s]/g,'');};connectionName=input('text','Google Ads · '+accountName(account));connectionName.required=true;connectionName.maxLength=100;form.append(note(raw.message||'O Google Data Manager não lista contas e ações. Informe o destino da venda uma vez; a autorização já está conectada.','trend'),field('ID da conta Google Ads *',customerId,'Copie os dez números da conta de anúncios, sem hífens.'),field('Nome desta conexão *',connectionName));}if(service==='ads'&&account.provider==='google'&&!googleCatalog){conversionAction=input('text','','ID da ação de conversão');conversionAction.required=true;conversionAction.pattern='[0-9]+';form.append(field('Ação de conversão de venda *',conversionAction,'Informe a ação de venda configurada na conta Google Ads selecionada.'));}if(service==='ads'){currency=input('text','BRL');currency.required=true;currency.pattern='[A-Za-z]{3}';currency.maxLength=3;form.append(field('Moeda das vendas',currency,'Use a mesma moeda dos valores registrados no CRM.'));}const shared=check('Disponibilizar à equipe autorizada',service==='email'?'Os integrantes liberados poderão usar esta caixa de e-mail.':'O recurso ficará disponível para os integrantes com acesso correspondente.',false);form.append(shared.wrap);if(service==='ads')form.append(note('Conectar o destino não ativa o envio automático. Confira as regras e a simulação em Tráfego e conversões antes de habilitar.','trend'));if(service==='actions')form.append(note('Autorizar uma conta não libera qualquer operação à IA. As ações precisam ser definidas e permitidas separadamente.','shield'));
    const results=el('div',undefined,'ic-activation-results');results.hidden=true;results.setAttribute('role','status');form.append(results);dialog.append(form);const footer=el('footer',undefined,'ic-inline-footer'),status=el('p',undefined,'ic-feedback');status.hidden=true;status.setAttribute('role','status');const controls=el('div',undefined,'ic-form-actions'),save=button('Ativar recursos selecionados',undefined,'ic-button ic-primary');save.type='submit';save.disabled=!manualGoogle&&!choices.some(choice=>!choice.control.disabled);controls.append(button('Fechar',()=>dialog.close(),'ic-button ic-secondary'),save);footer.append(status,controls);form.append(footer);body.append(form);
    form.onsubmit=async event=>{event.preventDefault();if(!form.reportValidity())return;const selectedResources=manualGoogle?[{resource:{id:customerId.value.trim(),name:connectionName.value.trim()},control:customerId}]:choices.filter(choice=>choice.control.checked&&!choice.control.disabled);if(!selectedResources.length){info(status,'Selecione pelo menos um recurso para ativar.',true);return;}setBusy(save,true);for(const tab of tabs.children)tab.disabled=true;for(const choice of choices)choice.control.disabled=true;results.hidden=false;results.replaceChildren();let failed=false;
      for(const {resource,control}of selectedResources){const row=el('div',undefined,'ic-activation-result');row.append(el('span',resource.name||resource.email||resource.id),badge('Conectando…','blue'));results.append(row);try{const value=await api('/accounts/'+encodeURIComponent(account.id)+'/connect','POST',{service,...(manualGoogle?{customerId:customerId.value.trim()}:{resourceId:resource.id}),name:resource.name||resource.email,shared:shared.control.checked,...(conversionAction?{conversionActionId:conversionAction.value.trim()}:{}),...(currency?{currency:currency.value.trim().toUpperCase()}: {})});const result=unwrap(value,'result'),ok=result?.success===true&&['connected','synced'].includes(result?.status);row.lastChild.replaceWith(badge(ok?'Ativo no CRM':'Revisar conexão',ok?'green':'amber'));if(!ok){failed=true;row.append(el('p',result.error||result.message||'O provedor não confirmou a ativação.'));}else{control.dataset.activated='true';if(service==='calendar'&&window.openCalendarAiActions&&can('ai.manage')){const use=button('Usar esta agenda na IA',()=>{dialog.close();window.openCalendarAiActions({calendarId:result.id});},'ic-text-button');row.append(use);}}}catch(error){failed=true;row.lastChild.replaceWith(badge('Não foi ativado','red'));row.append(el('p',error.message));}}
      await refresh(true);if(!dialog.open)return;for(const tab of tabs.children)tab.disabled=false;for(const choice of choices)choice.control.disabled=choice.resource.connectable===false||choice.resource.connected===true||choice.control.dataset.activated==='true';setBusy(save,false);save.disabled=manualGoogle?customerId.dataset.activated==='true':!choices.some(choice=>!choice.control.disabled);info(status,failed?'Alguns recursos precisam de revisão. Os itens já conectados foram preservados.':'Recursos ativados. Você já pode usá-los nas áreas correspondentes do CRM.',failed);
    };
  }
}
function disconnectDialog(account){const dialog=modal('Desconectar esta autorização?','Os recursos dependentes deixam de usar esta autorização. O histórico já registrado no CRM é preservado.','ic-disconnect-dialog'),form=el('form',undefined,'ic-form');form.id='ic-disconnect-form';form.append(el('p',account.email||accountName(account),'ic-confirm-account'),note('Para voltar a usar a conta, autorize novamente no provedor.'));dialog.append(form);const {save,status}=formFooter(dialog,form,'Desconectar autorização');save.classList.add('ic-danger-button');form.onsubmit=async event=>{event.preventDefault();setBusy(save,true);try{await api('/accounts/'+encodeURIComponent(account.id),'DELETE');dialog.close();await refresh(true);report('Autorização desconectada. O histórico do CRM foi preservado.');}catch(error){info(status,error.message,true);setBusy(save,false);}};dialog.showModal();}

async function handleReturn(){const params=new URLSearchParams(location.search),status=params.get('integration_oauth');if(!status)return;const accountId=params.get('accountId'),service=params.get('service'),error=params.get('integration_error');for(const key of ['integration_oauth','accountId','service','integration_error'])params.delete(key);const remaining=params.toString();history.replaceState(history.state,'',location.pathname+(remaining?'?'+remaining:'')+location.hash);await(window.crmAccessReady||window.crmSessionReady);await openIntegrationConnectCenter(status==='connected'&&accountId?{accountId,service}:{});if(status==='connected')report('Conta autorizada. Escolha os recursos que deseja ativar no CRM.');else report(error?'Não foi possível concluir a autorização. Tente novamente ou revise as permissões.':'A autorização não foi concluída. Nenhum recurso novo foi ativado.',true);}
document.addEventListener('crm:workspace-open',event=>{if(root&&event.detail?.id!==root.id)closeIntegrationConnectCenter();});
document.addEventListener('crm:permissions-changed',event=>{user=event.detail?.user||user;for(const dialog of dialogs)dialog.close();state.epoch++;state.providers=[];state.accounts=[];state.canManageApps=false;if(root)render();if(!canView())closeIntegrationConnectCenter();else if(root&&!root.hidden)void refresh(true);});
document.addEventListener('crm:data-updated',()=>{clearTimeout(updateTimer);updateTimer=setTimeout(()=>{if(root&&!root.hidden&&!document.hidden&&!dialogs.size)void refresh(true);},500);});
window.openIntegrationConnectCenter=openIntegrationConnectCenter;window.closeIntegrationConnectCenter=closeIntegrationConnectCenter;
void handleReturn().catch(()=>{});
