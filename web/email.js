import { icon } from './icons.js';

const $ = id => document.getElementById(id);
const el = (tag, text, cls) => { const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node; };
const button = (text, fn, cls='em-button') => { const node=el('button',text,cls);node.type='button';node.onclick=fn;return node; };
const field = (text, control, help) => { const node=el('label',undefined,'em-field');node.append(el('span',text),control);if(help)node.append(el('small',help));return node; };
const input = (type='text', placeholder='') => { const node=el('input');node.type=type;node.placeholder=placeholder;return node; };
const symbol = (name, cls='em-symbol') => { const node=el('span',undefined,cls);const svg=icon(name==='mail'?'messages':name);if(name==='mail')svg.querySelector('path').setAttribute('d','M3 5h18v14H3z M3 6l9 7 9-7');if(name==='refresh')svg.querySelector('path').setAttribute('d','M20 7v5h-5 M4 17v-5h5 M6 7a7 7 0 0 1 12-2l2 3 M18 17a7 7 0 0 1-12 2l-2-3');node.append(svg);return node; };
const action = (text,name,fn,cls='em-button') => {const node=button(text,fn,cls);node.prepend(symbol(name,'em-button-symbol'));return node;};
const select = (values,label) => {const node=el('select');if(label)node.setAttribute('aria-label',label);for(const [value,text]of values){const option=el('option',text);option.value=value;node.append(option);}return node;};
const dateLabel = value => {const date=new Date(value);return Number.isNaN(date.valueOf())?'Data indisponível':date.toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'});};
const shortDate = value => {const date=new Date(value);return Number.isNaN(date.valueOf())?'—':date.toLocaleDateString('pt-BR',{day:'2-digit',month:'short'});};
const sizeLabel = value => value<1024?value+' B':value<1024*1024?Math.ceil(value/1024)+' KB':(value/(1024*1024)).toFixed(1)+' MB';
const addressText = values => (Array.isArray(values)?values:values?[values]:[]).map(value=>typeof value==='string'?value:value.name?value.name+' <'+value.address+'>':value.address||'').filter(Boolean).join(', ');
const plainAddress = value => typeof value==='string'?value:value?.address||'';
const can = permission => window.crmAccess?.can?window.crmAccess.can(permission):Boolean(session?.permissions?.includes(permission));
const canConfigure = () => can('email.manage')&&can('integrations.manage');
const canLinkLead = () => can('email.view')&&(can('email.manage')||can('leads.edit'));
const canCreateLead = () => can('email.view')&&can('leads.create');
let root,feedback,stats,content,threadList,reader,search,accountFilter,directionFilter,tabs,loadMore,refreshButton,composeButton,settingsButton,leadFilter;
let imapSyncButton;
let session,state={accounts:[],messages:[],total:0,page:1,hasMore:false},filter={accountId:'',direction:'',unmatched:false,search:''},selectedThread='',epoch=0,readerEpoch=0,openEpoch=0,controller,readController,refreshTimer,searchTimer;
let accountDialog,composeDialog,linkDialog,editorDialog,createLeadDialog;
let currentLead,leadPanel,leadEpoch=0,leadOpenEpoch=0,leadController,leadRefreshTimer,lastLeadRefresh=0;
let emailAccessGeneration=0;
let archiveRefreshTimer, leadArchiveOnly=false, readerFocusRequest, refreshedListFocus;
const detailsCache=new Map();

async function api(path,method='GET',body,{signal,commandId}={}){
 const response=await fetch('/api'+path,{method,cache:'no-store',credentials:'same-origin',signal,...(body!==undefined?{headers:{'Content-Type':'application/json',...(commandId&&{'Idempotency-Key':commandId})},body:JSON.stringify(body)}:{})});
 const result=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(result.error||'Não foi possível concluir esta ação. Tente novamente.');error.code=result.code;error.messageId=result.messageId;error.status=response.status;throw error;}return result;
}
async function currentSession(){session=window.crmSessionUser?.()||window.crmAccess?.user?.()||await window.crmSessionReady||session;return session;}
function report(text='',error=false){if(!feedback)return;feedback.textContent=text;feedback.hidden=!text;feedback.dataset.error=String(error);}
function tell(node,text='',error=false){node.textContent=text;node.hidden=!text;node.dataset.error=String(error);}
function badge(text,tone='neutral'){const node=el('span',text,'em-badge');node.dataset.tone=tone;return node;}
function normalizeMessages(raw){return Array.isArray(raw)?{messages:raw,total:raw.length,hasMore:false,page:1,archiveOnly:false}: {messages:raw.messages||[],total:Number(raw.total??raw.messages?.length??0),hasMore:Boolean(raw.hasMore),page:Number(raw.page||1),archiveOnly:raw.archiveOnly===true};}
function accountName(id){return state.accounts.find(account=>account.id===id)?.name||'Caixa de e-mail';}
function statusBadge(message){
 if(message.direction==='in')return message.importStatus==='oversized'?badge('Conteúdo acima do limite','amber'):badge('Recebido','blue');
 const label={sent:'Enviado',accepted:'Aceito pelo servidor',uncertain:'Sem confirmação',failed:'Falha no envio',
  sending:'Enviando',queued:'Em fila',blocked:'Envio bloqueado',paused:'Pausado após restauração',invalid:'Conteúdo indisponível'};
 const tone=['uncertain','failed','blocked','paused','invalid'].includes(message.status)?'amber'
  :['queued','sending'].includes(message.status)?'blue':'green';
 return badge(label[message.status]||'Registro de envio',tone);
}
function empty(title,copy,fn){const node=el('div',undefined,'em-empty');node.append(symbol('mail'),el('h2',title),el('p',copy));if(fn)node.append(fn);return node;}
function newDialog(title,copy,cls=''){
 const dialog=el('dialog',undefined,'em-dialog '+cls);dialog.setAttribute('aria-label',title);const heading=el('header',undefined,'em-dialog-heading'),text=el('div');text.append(el('h2',title));if(copy)text.append(el('p',copy));const close=action('','x',()=>dialog.close(),'em-close');close.setAttribute('aria-label','Fechar '+title.toLowerCase());heading.append(text,close);dialog.append(heading);document.body.append(dialog);
 dialog.addEventListener('close',()=>{dialog.querySelectorAll('input[type=password]').forEach(node=>node.value='');dialog.remove();});
 dialog.addEventListener('click',event=>{if(event.target!==dialog)return;const bounds=dialog.getBoundingClientRect();if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)dialog.close();});return dialog;
}
function init(){
 if(root)return;root=el('section',undefined,'email-workspace');root.id='email-workspace';root.hidden=true;root.setAttribute('aria-labelledby','email-title');
 const heading=el('header',undefined,'em-header'),copy=el('div');const title=el('h1','Caixa de e-mails');title.id='email-title';copy.append(title);
 const actions=el('div',undefined,'em-header-actions');settingsButton=action('Caixas conectadas','plug',openAccounts,'em-button em-secondary');settingsButton.dataset.permission='email.manage integrations.manage';refreshButton=action('Atualizar','refresh',()=>load(true),'em-button em-secondary');composeButton=action('Novo e-mail','send',()=>openComposer(),'em-button em-primary');composeButton.id='email-compose';composeButton.dataset.permission='email.send';actions.append(settingsButton,refreshButton,composeButton);heading.append(copy,actions);
 imapSyncButton=action('Sincronizar IMAP','refresh',syncSelectedImap,'em-button em-secondary');
 imapSyncButton.hidden=true;imapSyncButton.dataset.permission='email.view';actions.insertBefore(imapSyncButton,refreshButton);
 stats=el('div',undefined,'em-stats');feedback=el('p',undefined,'em-feedback');feedback.hidden=true;feedback.setAttribute('role','status');
 const panel=el('div',undefined,'em-panel'),toolbar=el('div',undefined,'em-toolbar');tabs=el('div',undefined,'em-tabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label','Filtrar e-mails');for(const [value,title]of [['all','Histórico'],['unmatched','Sem lead vinculado']]){const tab=button(title,()=>{filter.unmatched=value==='unmatched';selectedThread='';load();},'em-tab');tab.dataset.emailTab=value;tabs.append(tab);}
 const filters=el('div',undefined,'em-filters');search=input('search','Buscar assunto, pessoa ou e-mail');search.id='email-search';search.setAttribute('aria-label','Buscar e-mails');search.oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{filter.search=search.value.trim();selectedThread='';load();},300);};accountFilter=select([['','Todas as caixas']],'Filtrar por caixa de e-mail');accountFilter.id='email-account-filter';accountFilter.onchange=()=>{filter.accountId=accountFilter.value;selectedThread='';load();};directionFilter=select([['','Recebidos e enviados'],['in','Recebidos'],['out','Enviados']],'Filtrar direção dos e-mails');directionFilter.id='email-direction-filter';directionFilter.onchange=()=>{filter.direction=directionFilter.value;selectedThread='';load();};filters.append(search,accountFilter,directionFilter);toolbar.append(tabs,filters);
 content=el('div',undefined,'em-content');threadList=el('div',undefined,'em-thread-list');threadList.setAttribute('aria-label','Conversas por e-mail');reader=el('div',undefined,'em-reader');reader.setAttribute('aria-live','polite');content.append(threadList,reader);loadMore=button('Carregar mais e-mails',()=>load(false,true),'em-button em-more');loadMore.hidden=true;leadFilter=el('div',undefined,'em-lead-filter');leadFilter.hidden=true;panel.append(toolbar,leadFilter,content,loadMore);root.append(heading,feedback,panel,stats);(document.querySelector('.workspace')||document.body).append(root);
}
function renderStats(){
 imapSyncButton.hidden=!state.accounts.some(account=>account.id===filter.accountId&&account.syntheticInbound&&account.syncEnabled);
 composeButton.hidden=!can('email.send')||(state.archiveOnly&&!state.accounts.some(account=>account.syntheticOutbound&&account.verified));settingsButton.hidden=state.archiveOnly||!canConfigure();stats.replaceChildren();const connected=state.accounts.filter(account=>account.verified).length;
 for(const [value,singular,plural] of [[connected,'caixa conectada','caixas conectadas'],[state.total,'e-mail no recorte','e-mails no recorte']]){
   const item=el('span',undefined,'em-stat');
   item.append(el('strong',String(value)),document.createTextNode(' '+(value===1?singular:plural)));stats.append(item);
 }
}
function syncSelectedImap(){
 const account=state.accounts.find(value=>value.id===filter.accountId&&value.syntheticInbound&&value.syncEnabled);
 if(account&&can('email.view')){
   const accessGeneration=emailAccessGeneration;
   return runAccount(account,'sync',imapSyncButton,feedback,()=>load(true,false,true),
     ()=>accessGeneration===emailAccessGeneration&&!root.hidden&&filter.accountId===account.id);
 }
}
function syncFilters(){leadFilter.replaceChildren();leadFilter.hidden=!filter.leadId;if(filter.leadId){leadFilter.append(el('span','Histórico de '+(filter.leadName||'um lead')),button('Ver todos os leads',()=>{delete filter.leadId;delete filter.leadName;selectedThread='';load();},'em-button em-quiet'));}const active=filter.accountId;accountFilter.replaceChildren();for(const [id,text]of [['','Todas as caixas'],...state.accounts.map(account=>[account.id,account.name+' · '+account.email])]){const option=el('option',text);option.value=id;accountFilter.append(option);}accountFilter.value=active;if(!accountFilter.value)filter.accountId='';for(const tab of tabs.children)tab.setAttribute('aria-pressed',String((tab.dataset.emailTab==='unmatched')===filter.unmatched));}
function threadsFor(messages){
 const identity=(account,id)=>JSON.stringify([account,id]);
 const identifiers=new Map(messages.filter(message=>message.messageId)
  .map(message=>[identity(message.accountId,message.messageId),message]));
 function keyFor(message){
  if(message.threadId)return message.accountId+':'+message.threadId;
  let item=message;
  const seen=new Set();
  while(item.inReplyTo && !seen.has(item.inReplyTo)){
   const parent=identifiers.get(identity(item.accountId,item.inReplyTo));
   if(!parent)break;
   seen.add(item.inReplyTo);
   item=parent;
  }
  if(item.inReplyTo)return item.accountId+':'+item.inReplyTo;
  if(item.messageId)return item.accountId+':'+item.messageId;
  const subject=String(item.subject||'Sem assunto').replace(/^(?:(?:re|res|fw|fwd|enc)\s*:\s*)+/ig,'').trim().toLocaleLowerCase('pt-BR');
  return item.accountId+':'+(item.leadId||addressText(item.direction==='in'?item.from:item.to))+':'+subject;
 }
 const grouped=new Map();for(const message of messages){const key=keyFor(message);if(!grouped.has(key))grouped.set(key,{key,messages:[]});grouped.get(key).messages.push(message);}return [...grouped.values()].map(thread=>{thread.messages.sort((a,b)=>Date.parse(a.date)-Date.parse(b.date));thread.latest=thread.messages.at(-1);thread.topic=thread.messages.find(message=>message.subject?.trim())?.subject||'Sem assunto';return thread;}).sort((a,b)=>Date.parse(b.latest.date)-Date.parse(a.latest.date));
}
async function load(forceAccounts=false,append=false,preserveFeedback=false,selectMessageId){
 init();await currentSession();if(root.hidden)return;if(!can('email.view')){root.hidden=true;return;}const request=++epoch;controller?.abort();controller=new AbortController();const signal=controller.signal;root.setAttribute('aria-busy','true');refreshButton.disabled=true;if(!preserveFeedback)report();
 if(!append&&!state.messages.length){threadList.replaceChildren(el('p','Carregando o histórico…','em-loading'));reader.replaceChildren();}
 try{
  if(forceAccounts||!state.accounts.length){const accounts=await api('/email/accounts','GET',undefined,{signal});if(request!==epoch)return;state.accounts=Array.isArray(accounts)?accounts:accounts.accounts||[];state.archiveOnly=accounts.archiveOnly===true;syncFilters();renderStats();}
  const page=append?state.page+1:1,query=new URLSearchParams({page:String(page),limit:'40',...(filter.accountId&&{accountId:filter.accountId}),...(filter.leadId&&{leadId:String(filter.leadId)}),...(filter.direction&&{direction:filter.direction}),...(filter.search&&{search:filter.search}),...(filter.unmatched&&{unmatched:'1'})});const raw=normalizeMessages(await api('/email/messages?'+query,'GET',undefined,{signal}));if(request!==epoch)return;state={...state,...raw,messages:append?[...new Map([...state.messages,...raw.messages].map(message=>[message.id,message])).values()]:raw.messages};syncFilters();renderStats();renderMessages(undefined,selectMessageId);loadMore.hidden=!state.hasMore;
 }catch(error){
   if(error.name==='AbortError'||request!==epoch)return;
   const restore=[refreshedListFocus?.from,readerFocusRequest?.from].some(origin=>origin&&focusStayedAt(origin));
   refreshedListFocus=readerFocusRequest=undefined;
   report(error.message,true);
   if(!state.messages.length){
     content.dataset.empty='true';content.dataset.threadOpen='false';threadList.replaceChildren();
     const retry=button('Tentar novamente',()=>load(true),'em-button em-secondary');
     reader.replaceChildren(empty('Não foi possível abrir os e-mails','Verifique a conexão e tente novamente.',retry));
     if(restore)retry.focus({preventScroll:true});
   }
 }
 finally{if(request===epoch){root.removeAttribute('aria-busy');refreshButton.disabled=false;}}
}
let previousListScroll=0;
function openThread(key){
 previousListScroll=threadList.scrollTop;
 selectedThread=key;
 readerFocusRequest={key, from:document.activeElement, target:'heading', scroll:true};
 renderMessages();
}
function returnToEmailList(key){
 selectedThread='';
 readerFocusRequest=undefined;
 renderMessages(key);
 threadList.scrollTop=previousListScroll;
 const restored=threadList.querySelector(':focus');if(restored)restored.scrollIntoView({block:'nearest'});
}
function focusStayedAt(origin){
 return origin===document.activeElement||(!origin?.isConnected&&document.activeElement===document.body);
}
function rememberReaderFocus(active){
 if(!selectedThread||!reader.contains(active))return;
 const target=active.matches('.em-attachment')?{href:active.getAttribute('href')}
  :active.matches('.em-reader-back')?'back':'heading';
 readerFocusRequest={key:selectedThread,from:active,target,scroll:false};
}
function focusPendingReader(thread, heading){
 const request=readerFocusRequest;
 if(request?.key!==thread.key)return;
 readerFocusRequest=undefined;
 if(!heading||!focusStayedAt(request.from))return;
 let target=heading;
 if(request.target==='back')target=reader.querySelector('.em-reader-back')??heading;
 else if(request.target?.href){
   target=[...reader.querySelectorAll('.em-attachment')].find(link=>link.getAttribute('href')===request.target.href)??heading;
 }
 if(target===heading)heading.tabIndex=-1;
 target.focus({preventScroll:true});
 if(request.scroll&&window.matchMedia('(max-width:720px)').matches){
   target.scrollIntoView({block:'start',behavior:window.matchMedia('(prefers-reduced-motion:reduce)').matches?'auto':'smooth'});
 }
}
function clearReaderSelection(){
 if(readerFocusRequest&&focusStayedAt(readerFocusRequest.from))accountFilter.focus({preventScroll:true});
 readerFocusRequest=undefined;selectedThread='';
 readerEpoch++;readController?.abort();reader.removeAttribute('aria-busy');
}
function renderMessages(focusKey,selectMessageId){
 const prior=document.activeElement;
 const focused=focusKey??(threadList.contains(prior)?prior.dataset.threadKey:undefined)
  ??(refreshedListFocus&&focusStayedAt(refreshedListFocus.from)?refreshedListFocus.key:undefined);
 const focusFromList=readerFocusRequest?.from===prior&&threadList.contains(prior);
 if(!readerFocusRequest?.scroll)rememberReaderFocus(prior);
 refreshedListFocus=undefined;
 const threads=threadsFor(state.messages),buttons=new Map();
 if(selectMessageId)selectedThread=threads.find(thread=>thread.messages.some(message=>message.id===selectMessageId))?.key||selectedThread;
 const activeThread=threads.find(thread=>thread.key===selectedThread);
 content.dataset.threadOpen=String(Boolean(activeThread));
 content.dataset.empty=String(!threads.length);
 const scroll=threadList.scrollTop;
 threadList.replaceChildren();
 if(state.archiveOnly&&!filter.accountId&&!state.accounts.some(account=>account.syntheticOutbound))report('Consulta ao histórico de e-mails arquivado. Os envios estão pausados.');
 if(!threads.length){
   const filtered=Boolean(filter.search||filter.direction||filter.accountId||filter.unmatched||filter.leadId);
   const title=state.archiveOnly?'Arquivo de e-mails':filtered?'Nenhum e-mail neste recorte':'Nenhum e-mail disponível';
   let hint=filtered?'Altere a busca ou os filtros para consultar outro recorte.':'Os e-mails das caixas conectadas aparecem aqui.';
   let next;
   if(!state.archiveOnly&&!filtered&&!state.accounts.length&&canConfigure()){
     hint='Conecte uma caixa para consultar as mensagens.';next=action('Conectar uma caixa','plug',()=>openAccountEditor(),'em-button em-primary');
   }
   reader.replaceChildren(empty(title,hint,next));threadList.append(el('p','Nenhuma conversa encontrada.','em-list-empty'));
   if(focused)accountFilter.focus({preventScroll:true});clearReaderSelection();return;
 }
 for(const thread of threads){const message=thread.latest,item=button('',()=>openThread(thread.key),'em-thread');item.dataset.threadKey=thread.key;buttons.set(thread.key,item);item.setAttribute('aria-pressed',String(selectedThread===thread.key));const top=el('div',undefined,'em-thread-top'),who=addressText(message.direction==='in'?message.from:message.to)||'Contato';top.append(el('strong',who),el('time',shortDate(message.date)));const subject=el('span',thread.topic,'em-thread-subject'),snippet=el('p',message.textSnippet||'Abra para acompanhar esta mensagem.','em-thread-snippet'),bottom=el('div',undefined,'em-thread-bottom');bottom.append(el('span',accountName(message.accountId)),(message.outbound?statusBadge(message):badge(thread.messages.length>1?thread.messages.length+' e-mails':message.direction==='in'?'Recebido':'Enviado')));if(!message.leadId)bottom.append(badge('Sem lead','amber'));item.append(top,subject,snippet,bottom);threadList.append(item);}
 if(!activeThread)threadList.scrollTop=scroll;
 if(focused)(buttons.get(focused)??accountFilter).focus({preventScroll:!focusKey});
 if(focusFromList)readerFocusRequest.from=document.activeElement;
 if(activeThread)void renderThread(activeThread);
 else{
   clearReaderSelection();
   reader.replaceChildren(empty('Selecione uma conversa','Abra um e-mail na lista para ler o histórico.'));
 }
}
async function fullMessage(message,{signal}={}){
 if(detailsCache.has(message.id))return detailsCache.get(message.id);
 const query=message.archived||message.outbound||message.syntheticInbound?new URLSearchParams({accountId:message.accountId,direction:message.direction,
  ...(message.leadId?{leadId:String(message.leadId)}:{unmatched:'1'})}):null;
 const raw=await api('/email/messages/'+encodeURIComponent(message.id)+(query?'?'+query:''),'GET',undefined,{signal});
 const detail=raw.message||raw;if(!signal?.aborted)detailsCache.set(message.id,detail);return detail;
}
function replyCandidate(messages,archiveOnly){
 if(!can('email.send'))return null;
 return archiveOnly ? messages.findLast(message=>message.canReply===true) : messages.at(-1);
}
async function renderThread(thread){
 const request=++readerEpoch;readController?.abort();readController=new AbortController();const signal=readController.signal;reader.replaceChildren(el('p','Abrindo a conversa…','em-loading'));reader.setAttribute('aria-busy','true');
 try{const messages=await Promise.all(thread.messages.map(message=>fullMessage(message,{signal})));if(request!==readerEpoch||selectedThread!==thread.key)return;reader.replaceChildren();const heading=el('header',undefined,'em-reader-heading'),copy=el('div');copy.append(el('p',accountName(thread.latest.accountId),'em-eyebrow'),el('h2',thread.topic));const actions=el('div',undefined,'em-reader-actions');actions.append(button('Voltar à lista',()=>returnToEmailList(thread.key),'em-button em-secondary em-reader-back'));if(thread.latest.leadId&&window.crmOpenLead)actions.append(action('Abrir lead','arrowUp',()=>window.crmOpenLead(thread.latest.leadId),'em-button em-secondary'));const reply=replyCandidate(messages,state.archiveOnly);if(reply)actions.append(action('Responder','send',()=>openComposer({message:reply,leadId:reply.leadId}),'em-button em-primary'));if((!state.archiveOnly||thread.latest.canCreateLeadArchived)&&!thread.latest.leadId&&canCreateLead()){const create=action('Criar lead deste e-mail','users',()=>openCreateLeadDialog(messages.at(-1)||thread.latest),'em-button em-secondary');create.dataset.permission='email.view leads.create';actions.append(create);}if((!state.archiveOnly||thread.latest.canLinkArchived)&&!thread.latest.leadId&&canLinkLead()){const link=action('Vincular lead','users',()=>openLinkDialog(thread.latest),'em-button em-secondary');link.dataset.permission='email.view';link.dataset.permissionAny='email.manage leads.edit';actions.append(link);}heading.append(copy,actions);reader.append(heading);for(const message of messages)reader.append(messageCard(message,thread.topic));focusPendingReader(thread,copy.querySelector('h2'));}
 catch(error){if(error.name==='AbortError'||request!==readerEpoch)return;reader.replaceChildren(empty('Não foi possível abrir a mensagem',error.message,button('Tentar novamente',()=>openThread(thread.key),'em-button em-secondary')),button('Voltar à lista',()=>returnToEmailList(thread.key),'em-button em-secondary em-reader-back'));focusPendingReader(thread,reader.querySelector('h2'));}finally{if(request===readerEpoch)reader.removeAttribute('aria-busy');}
}
function messageCard(message,topic){
 const card=el('article',undefined,'em-message');card.dataset.direction=message.direction;const heading=el('header',undefined,'em-message-heading'),avatar=el('span',message.direction==='in'?'↓':'↑','em-message-avatar'),identity=el('div');identity.append(el('strong',addressText(message.from)||'Remetente'),el('span','Para: '+(addressText(message.to)||'Destinatário')));if(addressText(message.cc))identity.append(el('span','Cc: '+addressText(message.cc)));heading.append(avatar,identity,el('time',dateLabel(message.date)));const state=el('div',undefined,'em-message-state');state.append(statusBadge(message));if(message.sentAppendWarning||message.warning||message.sentCopyStatus==='failed')state.append(el('small',message.sentAppendWarning||message.warning||'O envio está arquivado no CRM, mas a pasta Enviados do provedor não confirmou a cópia.'));const body=el('div',message.text||message.textSnippet||'Esta mensagem não contém texto legível.','em-message-body');card.append(heading);
 if(topic&&message.subject&&message.subject!==topic)card.append(el('h3',message.subject,'em-message-subject'));
 card.append(state,body);
 if(message.attachmentsPending)card.append(el('p','Os anexos desta mensagem estão em conferência.','em-inline-error'));
 if(message.attachments?.length){const attachments=el('div',undefined,'em-attachments');for(const attachment of message.attachments){const link=el('a',undefined,'em-attachment');link.href='/api/email/attachments/'+encodeURIComponent(attachment.id);link.download=attachment.name||'anexo';link.append(symbol('bookmark'),el('span',attachment.name||'Anexo'),el('small',sizeLabel(attachment.size||0)));attachments.append(link);}card.append(attachments);}return card;
}

async function openAccounts(){
 await currentSession();if(!canConfigure())return;if(accountDialog?.open){accountDialog.focus();return;}const dialog=newDialog('Caixas conectadas','Várias caixas, uma visão completa do relacionamento.','em-accounts-dialog');accountDialog=dialog;const body=el('div',undefined,'em-dialog-body'),status=el('p',undefined,'em-dialog-feedback');status.hidden=true;status.setAttribute('role','status');const create=action('Conectar caixa','plug',()=>{if(window.openIntegrationConnectCenter){dialog.close();void window.openIntegrationConnectCenter({service:'email'});}else void openAccountEditor();},'em-button em-primary');body.append(status,create);if(window.openIntegrationConnectCenter)body.append(button('Conexão avançada · IMAP / SMTP',()=>openAccountEditor(),'em-button em-quiet'));dialog.append(body);dialog.showModal();
 async function refresh(){try{const result=await api('/email/accounts');if(!dialog.open)return;state.accounts=Array.isArray(result)?result:result.accounts||[];render();}catch(error){tell(status,error.message,true);}}
 function render(){body.querySelector('.em-account-list')?.remove();const list=el('div',undefined,'em-account-list');for(const account of state.accounts){const card=el('article',undefined,'em-account-card'),top=el('div',undefined,'em-account-top'),copy=el('div');copy.append(el('h3',account.name),el('p',account.email));top.append(symbol('mail'),copy,badge(account.verified?'Conexão validada':'Precisa de atenção',account.verified?'green':'amber'));const meta=el('p','Última sincronização: '+(account.lastSyncAt?dateLabel(account.lastSyncAt):'ainda não realizada'),'em-account-meta');if(account.lastError)card.append(el('p',account.lastError,'em-account-error'));const actions=el('div',undefined,'em-account-actions');actions.append(button('Configurar',()=>openAccountEditor(account),'em-button em-secondary'),button('Testar conexão',event=>runAccount(account,'test',event.currentTarget,status,refresh),'em-button em-quiet'),button('Sincronizar',event=>runAccount(account,'sync',event.currentTarget,status,async()=>{await refresh();if(root&&!root.hidden)await load(true,false,true);if(currentLead)await refreshLeadPanel();}),'em-button em-quiet'),button('Desconectar',async event=>{if(!confirm('Desconectar esta caixa? O histórico já recebido fica preservado no CRM.'))return;event.currentTarget.disabled=true;try{await api('/email/accounts/'+encodeURIComponent(account.id),'DELETE');await refresh();if(root&&!root.hidden)await load(true,false,true);}catch(error){tell(status,error.message,true);event.currentTarget.disabled=false;}},'em-button em-danger'));card.prepend(top);card.append(meta,actions);list.append(card);}if(!state.accounts.length)list.append(empty('Uma caixa conectada, muitas conversas possíveis',window.openIntegrationConnectCenter?'Conecte Google ou Microsoft autorizando sua conta. Para servidores próprios, use a conexão avançada.':'Use IMAP para receber e SMTP para enviar. A conexão é validada antes de ser salva.'));body.append(list);}
 dialog.addEventListener('crm:email-refresh',refresh);await refresh();
}
function imapSyncStatus(result){
 const count=Number(result.imported)||0;
 const received=count===1?'1 e-mail recebido.':count>1?count+' e-mails recebidos.':'';
 if(result.remainingBackfill)return (received?received+' ':'')+'Ainda há registros a conferir. Use Sincronizar IMAP para continuar.';
 return received||'A caixa já está atualizada.';
}
async function runAccount(account,operation,control,status,after,isCurrent=()=>true){control.disabled=true;tell(status,operation==='sync'?'Sincronizando esta caixa…':'Validando a conexão…');try{const result=await api('/email/accounts/'+encodeURIComponent(account.id)+'/'+operation,'POST',{});if(!isCurrent())return;tell(status,operation==='sync'?(account.syntheticInbound?imapSyncStatus(result):result.remainingBackfill?'Novos e-mails importados. Ainda há histórico anterior disponível; sincronize novamente para continuar.':'Sincronização concluída. O histórico disponível foi atualizado.'):account.native||account.oauthAccountId||['google','microsoft'].includes(account.provider)?'Autorização da conta validada com o provedor.':'Conexão com IMAP e SMTP validada.');await after?.(result);}catch(error){if(isCurrent())tell(status,error.message,true);}finally{if(control.isConnected)control.disabled=false;}}
const providerTemplates={gmail:{name:'Gmail / Google Workspace',imap:{host:'imap.gmail.com',port:993,secure:true},smtp:{host:'smtp.gmail.com',port:465,secure:true},help:'Use uma senha de aplicativo quando disponível ou um token OAuth autorizado. Contas gerenciadas podem exigir liberação do administrador.'},outlook:{name:'Outlook / Microsoft 365',imap:{host:'outlook.office365.com',port:993,secure:true},smtp:{host:'smtp.office365.com',port:587,secure:false},help:'O Microsoft 365 costuma exigir OAuth e habilitação de IMAP/SMTP no tenant. O token precisa estar autorizado para os protocolos usados.'},custom:{name:'Outra plataforma',imap:{host:'',port:993,secure:true},smtp:{host:'',port:587,secure:false},help:'Informe os servidores IMAP e SMTP do seu provedor. Qualquer plataforma que disponibilize esses protocolos pode ser conectada.'}};
async function openAccountEditor(existing){
 await currentSession();if(!canConfigure())return;if(existing&&(existing.native||existing.oauthAccountId||['google','microsoft'].includes(existing.provider))){if(accountDialog?.open)accountDialog.close();if(window.openIntegrationConnectCenter)return window.openIntegrationConnectCenter({accountId:existing.oauthAccountId,provider:existing.oauthAccountId?undefined:existing.provider,service:'email'});return report('Esta caixa usa a autorização do provedor. Gerencie-a na central de integrações.');}if(editorDialog?.open)editorDialog.close();const dialog=newDialog(existing?'Configurar caixa':'Conectar caixa de e-mail','Conecte seu provedor com os protocolos abertos IMAP e SMTP.','em-account-editor');editorDialog=dialog;const form=el('form',undefined,'em-dialog-body');form.id='email-account-form';const status=el('p',undefined,'em-dialog-feedback');status.hidden=true;status.setAttribute('role','status');let editing=Boolean(existing),busy=false;
 const provider=select(Object.entries(providerTemplates).map(([id,value])=>[id,value.name]),'Modelo de conexão');provider.id='email-provider';provider.value='custom';const guidance=el('p',undefined,'em-connection-guide');const name=input('text','Ex.: Comercial, atendimento ou B2B');name.id='email-account-name';name.required=true;name.maxLength=80;name.value=existing?.name||'';const email=input('email','voce@suaempresa.com.br');email.id='email-account-address';email.required=true;email.autocomplete='email';email.value=existing?.email||'';const basics=el('div',undefined,'em-grid');basics.append(field('Nome da caixa *',name),field('E-mail da caixa *',email));form.append(field('Sua plataforma',provider),guidance,basics);
 const protocols={};for(const [kind,label]of [['imap','Recebimento · IMAP'],['smtp','Envio · SMTP']]){const stored=existing?.[kind]||{},section=el('fieldset',undefined,'em-protocol');section.append(el('legend',label));const host=input('text',kind==='imap'?'imap.seuprovedor.com':'smtp.seuprovedor.com');host.id='email-'+kind+'-host';host.required=true;host.autocomplete='off';host.value=stored.host||'';const port=input('number');port.id='email-'+kind+'-port';port.min='1';port.max='65535';port.required=true;port.value=String(stored.port||(kind==='imap'?993:587));const security=select([['tls','TLS direto'],['starttls','STARTTLS obrigatório']],'Segurança de '+kind.toUpperCase());security.id='email-'+kind+'-security';security.value=stored.secure===false?'starttls':kind==='imap'||stored.secure?'tls':'starttls';const auth=select([['password','Senha de aplicativo'],['oauth2','Token de acesso OAuth']],'Autenticação de '+kind.toUpperCase());auth.id='email-'+kind+'-auth';auth.value=stored.authType||(stored.accessTokenConfigured?'oauth2':'password');const user=input('text',stored.userMasked?stored.userMasked+' · deixe vazio para manter':'Normalmente, seu e-mail completo');user.id='email-'+kind+'-user';user.autocomplete='username';user.required=!editing;const secret=input('password',stored.passwordConfigured||stored.accessTokenConfigured?'Credencial protegida · deixe vazio para manter':'Credencial autorizada pelo seu provedor');secret.id='email-'+kind+'-secret';secret.autocomplete='new-password';secret.required=!editing;secret.maxLength=8192;const grid=el('div',undefined,'em-grid');grid.append(field('Servidor *',host),field('Porta *',port),field('Segurança',security),field('Autenticação',auth),field('Usuário'+(!editing?' *':''),user),field('Credencial'+(!editing?' *':''),secret,editing?'Deixe em branco para manter a credencial já salva.':'Este valor será guardado de forma protegida.'));section.append(grid);protocols[kind]={host,port,security,auth,user,secret};form.append(section);}
 const switches=el('div',undefined,'em-switches'),flags={};for(const [key,title,copy,value]of [['syncEnabled','Sincronizar automaticamente','Buscar novos e-mails enquanto o servidor do CRM estiver em execução.',existing?.syncEnabled!==false],['createLeads','Criar leads para novos remetentes','Quando não houver um lead com aquele e-mail, criar um contato para vincular a conversa.',existing?.createLeads===true],['shared','Disponibilizar para a equipe liberada','Cada pessoa continua vendo somente os históricos permitidos para seu acesso.',existing?.shared===true]]){const label=el('label',undefined,'em-switch'),control=input('checkbox');control.checked=value;control.id='email-'+key;const copyNode=el('span');copyNode.append(el('strong',title),el('small',copy));label.append(control,copyNode);switches.append(label);flags[key]=control;}form.append(switches);
 const note=el('p','Tokens OAuth precisam continuar válidos. Esta conexão não cria uma autorização OAuth nem renova tokens de todos os provedores. Use a autorização oferecida pelo seu serviço.','em-field-help');const footer=el('div',undefined,'em-dialog-footer'),save=button(editing?'Validar e salvar':'Validar e conectar',null,'em-button em-primary');save.id='email-account-save';save.type='submit';footer.append(button('Cancelar',()=>dialog.close(),'em-button em-secondary'),save);form.append(note,status,footer);dialog.append(form);
 function setProvider(){const template=providerTemplates[provider.value];guidance.textContent=template.help;for(const kind of ['imap','smtp']){protocols[kind].host.value=template[kind].host;protocols[kind].port.value=template[kind].port;protocols[kind].security.value=template[kind].secure?'tls':'starttls';}}
 provider.onchange=setProvider;guidance.textContent=providerTemplates.custom.help;email.onchange=()=>{if(!editing)for(const protocol of Object.values(protocols))if(!protocol.user.value)protocol.user.value=email.value.trim();};
 form.onsubmit=async event=>{event.preventDefault();if(busy||!canConfigure()||!form.reportValidity())return;const payload={name:name.value.trim(),email:email.value.trim(),syncEnabled:flags.syncEnabled.checked,createLeads:flags.createLeads.checked,shared:flags.shared.checked};for(const [kind,control]of Object.entries(protocols)){const settings={host:control.host.value.trim(),port:Number(control.port.value),secure:control.security.value==='tls',authType:control.auth.value};if(control.user.value.trim())settings.user=control.user.value.trim();if(control.secret.value)settings[settings.authType==='oauth2'?'accessToken':'password']=control.secret.value;payload[kind]=settings;}busy=true;save.disabled=true;save.textContent='Validando IMAP e SMTP…';tell(status,'Aguarde a validação. A conexão anterior só é substituída se este teste funcionar.');try{await api('/email/accounts'+(editing?'/'+encodeURIComponent(existing.id):''),editing?'PATCH':'POST',payload);for(const value of Object.values(protocols))value.secret.value='';dialog.close();report('Caixa conectada. A autenticação de recebimento e envio foi validada.');if(accountDialog?.open)accountDialog.dispatchEvent(new Event('crm:email-refresh'));if(root&&!root.hidden)await load(true,false,true);if(currentLead)await refreshLeadPanel();}catch(error){tell(status,error.message,true);}finally{busy=false;if(save.isConnected){save.disabled=false;save.textContent=editing?'Validar e salvar':'Validar e conectar';}}};dialog.showModal();name.focus();
}

async function visibleLeads(){const result=await api('/workspace-context');return Array.isArray(result)?result:result.leads||[];}
async function openComposer({lead,message,leadId}={}){
 await currentSession();if(!can('email.send'))return;if(composeDialog?.open){composeDialog.focus();return;}const dialog=newDialog(message?'Responder e-mail':'Novo e-mail','Sua mensagem fica arquivada no histórico do lead.','em-compose-dialog');composeDialog=dialog;dialog.dataset.leadId=String(lead?.id||leadId||message?.leadId||'');const form=el('form',undefined,'em-dialog-body');form.id='email-compose-form';const status=el('p',undefined,'em-dialog-feedback');status.hidden=true;status.setAttribute('role','status');form.append(status);dialog.append(form);dialog.showModal();let busy=false,uncertain=false,leads=[],accounts=[],attachments=[];
 try{const results=await Promise.all([api('/email/accounts'),visibleLeads()]);if(!dialog.open)return;accounts=Array.isArray(results[0])?results[0]:results[0].accounts||[];leads=results[1];}catch(error){tell(status,error.message,true);form.append(button('Fechar',()=>dialog.close(),'em-button em-secondary'));return;}
 const usable=accounts.filter(account=>account.verified!==false&&(!account.syntheticInbound||account.syntheticOutbound));if(!usable.length){tell(status,'Conecte e valide uma caixa antes de enviar e-mails.',true);if(canConfigure())form.append(action('Conectar caixa','plug',()=>{dialog.close();openAccountEditor();},'em-button em-primary'));form.append(button('Fechar',()=>dialog.close(),'em-button em-secondary'));return;}
 const validationOnly=usable.every(account=>account.syntheticOutbound);
 const lockedReply=validationOnly&&message?.canReply===true;
 if(lockedReply&&(!usable.some(value=>value.id===message.accountId&&value.syntheticOutbound)||
   !leads.some(value=>value.id===message.leadId))){
  tell(status,'A caixa ou o contato da resposta está indisponível.',true);
  form.append(button('Fechar',()=>dialog.close(),'em-button em-secondary'));
  return;
 }
 const validationCommand=validationOnly?crypto.randomUUID():undefined;
 const account=select(usable.map(value=>[value.id,value.name+' · '+value.email]),'Caixa de saída');account.id='email-compose-account';account.required=true;account.value=message?.accountId||usable[0].id;
 const leadSelect=select([['','Escolha um lead'],...leads.map(value=>[String(value.id),value.name+(value.email?' · '+value.email:'')])],'Lead do e-mail');leadSelect.id='email-compose-lead';leadSelect.required=true;leadSelect.value=String(lead?.id||leadId||message?.leadId||'');
 const to=input('email','cliente@empresa.com');to.id='email-compose-to';to.required=true;to.maxLength=254;to.autocomplete='off';const selectedLead=()=>leads.find(value=>String(value.id)===leadSelect.value)||lead;const replyAddress=message?.direction==='in'?plainAddress(message.from?.[0]):plainAddress(message?.to?.[0]);to.value=replyAddress||selectedLead()?.email||'';leadSelect.onchange=()=>{dialog.dataset.leadId=leadSelect.value;to.value=selectedLead()?.email||'';updateReplyNotice();};
 const subject=input('text','Assunto da conversa');subject.id='email-compose-subject';subject.required=true;subject.maxLength=300;subject.value=message?( /^re\s*:/i.test(message.subject||'')?message.subject:'Re: '+(message.subject||'Sem assunto')):'';
 const text=el('textarea');text.id='email-compose-text';text.required=true;text.maxLength=50000;text.rows=12;text.placeholder='Escreva uma mensagem clara e próxima. O restante do histórico continua no CRM.';
 const grid=el('div',undefined,'em-grid');grid.append(field('Enviar pela caixa',account),field('Vincular ao lead *',leadSelect));const replyNotice=el('p',undefined,'em-field-help');replyNotice.hidden=!message;const isOriginalReply=()=>Boolean(message?.id&&account.value===message.accountId&&Number(leadSelect.value)===message.leadId);function updateReplyNotice(){if(!message)return;replyNotice.textContent=isOriginalReply()?'Esta resposta será associada à conversa original.':'A caixa ou o lead foi alterado. O envio será uma nova mensagem, sem vínculo de resposta com a conversa anterior.';}account.onchange=updateReplyNotice;updateReplyNotice();form.append(grid,replyNotice,field('Para *',to),field('Assunto *',subject),field('Mensagem *',text));
 const uploads=el('div',undefined,'em-compose-uploads'),file=input('file');file.id='email-compose-files';file.multiple=true;file.hidden=true;const files=el('div',undefined,'em-compose-files');const upload=action('Anexar arquivos','bookmark',()=>file.click(),'em-button em-secondary');uploads.append(upload,el('small','Até 5 arquivos, somando no máximo 10 MB.'),file,files);form.append(uploads);
 if(validationOnly){
  to.readOnly=true;
  if(lockedReply){account.disabled=true;leadSelect.disabled=true;}
  uploads.hidden=true;
  form.insertBefore(el('p','Use o endereço de teste do contato. Esta caixa envia mensagens de texto.', 'em-field-help'),uploads);
 }
 function renderFiles(){files.replaceChildren();attachments.forEach((item,index)=>{const row=el('div',undefined,'em-compose-file');const remove=action('','x',()=>{attachments.splice(index,1);renderFiles();},'em-close');remove.setAttribute('aria-label','Remover '+item.name);row.append(el('span',item.name),el('small',sizeLabel(item.size)),remove);files.append(row);});}
 file.onchange=()=>{const next=[...attachments,...file.files];file.value='';if(next.length>5||next.reduce((sum,value)=>sum+value.size,0)>10*1024*1024){tell(status,'Use até 5 arquivos, com no máximo 10 MB no total.',true);return;}attachments=next;renderFiles();};
 const footer=el('div',undefined,'em-dialog-footer'),send=action('Enviar e-mail','send',null,'em-button em-primary');send.type='submit';send.id='email-send';footer.append(button('Cancelar',()=>dialog.close(),'em-button em-secondary'),send);form.append(el('p','O CRM registra a aceitação do servidor de saída. A entrega na caixa de entrada depende do provedor do destinatário.','em-field-help'),footer);
 dialog.addEventListener('close',()=>{attachments=[];text.value='';});form.onsubmit=async event=>{event.preventDefault();if(busy||uncertain||!can('email.send')||!form.reportValidity())return;busy=true;let sendAttempted=false;send.disabled=true;send.textContent='Enviando…';tell(status,'Enviando ao servidor da sua caixa. Aguarde a confirmação.');try{const payload={accountId:account.value,leadId:Number(leadSelect.value),to:to.value.trim(),subject:subject.value.trim(),text:text.value,...(isOriginalReply()&&{inReplyTo:message.id})};if(attachments.length)payload.attachments=await Promise.all(attachments.map(async value=>({name:value.name,mime:value.type||'application/octet-stream',base64:await fileBase64(value)})));sendAttempted=true;const raw=await api('/email/messages/send','POST',payload,{commandId:validationCommand});const result=raw.message||raw;
  if(validationOnly&&result.outbound){
   if(!dialog.open)return;
   filter.accountId=result.accountId;filter.unmatched=false;filter.direction=lockedReply?'':'out';filter.search='';
   if(directionFilter)directionFilter.value=filter.direction;if(search)search.value='';
   selectedThread=result.accountId+':'+(result.inReplyTo||result.messageId);
   detailsCache.delete(result.id);
   if(['queued','sending','accepted'].includes(result.status)){
    dialog.close();
    report(result.status==='accepted'?'O servidor de e-mail aceitou a mensagem.':'O envio entrou na fila.');
    if(root&&!root.hidden)await load(false,false,true,result.id);
    if(currentLead?.id===payload.leadId)await refreshLeadPanel();
   }else{
    uncertain=true;send.disabled=true;send.textContent='Envio sem confirmação';
    tell(status,'Resultado sem confirmação. Confira o registro antes de enviar outra mensagem.',true);
    footer.append(button('Ver histórico da caixa',()=>{dialog.close();if(root&&!root.hidden)void load(false,false,false,result.id);},'em-button em-secondary'));
   }
   return;
  }
  const accepted=raw.accepted===true||['accepted','sent'].includes(result.status);if(!accepted||result.status==='uncertain'||result.status==='failed'||raw.accepted===false){uncertain=true;tell(status,result.error||raw.error||'O servidor não confirmou o envio. Confira a caixa antes de tentar novamente.',true);send.disabled=true;send.textContent='Conferir envio na caixa';return;}dialog.close();report('O servidor de e-mail aceitou a mensagem. O envio foi arquivado no histórico do lead.'+(raw.warning?' '+raw.warning:''));detailsCache.clear();if(root&&!root.hidden)await load(false,false,true);if(currentLead?.id===payload.leadId)await refreshLeadPanel();window.dispatchEvent(new Event('crm:email-updated'));}catch(error){tell(status,error.message,true);uncertain=error.code==='email_send_uncertain'||sendAttempted&&(error.status===undefined||error.status>=500&&error.code!=='email_send_failed');send.disabled=uncertain;send.textContent=uncertain?'Confira o histórico antes de reenviar':'Enviar e-mail';if(uncertain){detailsCache.clear();if(currentLead)void refreshLeadPanel();if(root&&!root.hidden)void load();}}finally{busy=false;}};text.focus();
}
function fileBase64(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');reader.onerror=()=>reject(new Error('Não foi possível ler '+file.name));reader.readAsDataURL(file);});}
function matchedEmail(value){
 const text=String(value||'').trim().toLowerCase(),at=text.lastIndexOf('@'),domain=text.slice(at+1);
 if(at<1||/[\x00-\x20\x7f/\\?#%@:\[\]]/u.test(domain.normalize('NFKC')))return '';
 try{return text.slice(0,at+1)+new URL('https://'+domain+'/').hostname;}catch{return '';}
}
async function openLinkDialog(message){
 await currentSession();if(!canLinkLead())return;if(linkDialog?.open){linkDialog.focus();return;}
 const dialog=newDialog('Vincular ao lead','Escolha o contato que deve receber este e-mail em seu histórico.','em-link-dialog');linkDialog=dialog;const form=el('form',undefined,'em-dialog-body'),status=el('p',undefined,'em-dialog-feedback');status.hidden=true;status.setAttribute('role','status');form.append(status);dialog.append(form);dialog.showModal();
 if(canCreateLead()&&((!message.archived&&!message.syntheticInbound)||message.canCreateLeadArchived)){const create=button('Criar lead deste e-mail',()=>{dialog.close();void openCreateLeadDialog(message);},'em-button em-secondary');const suggestion=el('div',undefined,'em-create-lead-suggestion');suggestion.append(el('p','Ainda não existe um contato para esta pessoa?'),create);form.append(suggestion);}
 let leads;
 try{leads=await visibleLeads();if(!dialog.open)return;}catch(error){tell(status,error.message,true);return;}
 if(message.canLinkArchived){
  const participants=message.direction==='in'?message.from:message.to;
  const addresses=new Set((participants||[]).map(participant=>matchedEmail(plainAddress(participant))).filter(Boolean));
  addresses.delete(matchedEmail(state.accounts.find(account=>account.id===message.accountId)?.email));
  leads=leads.filter(lead=>addresses.has(matchedEmail(lead.email)));
  if(!leads.length){tell(status,'Nenhum contato acessível tem o mesmo endereço deste e-mail.');return;}
 }
 const choice=select([['','Escolha um lead'],...leads.map(lead=>[String(lead.id),lead.name+(lead.email?' · '+lead.email:'')])],'Lead para vincular');choice.required=true;choice.id='email-link-lead';const save=button('Vincular e-mail',null,'em-button em-primary');save.type='submit';form.append(field('Lead *',choice),save);let busy=false;form.onsubmit=async event=>{event.preventDefault();if(busy||!canLinkLead()||!form.reportValidity())return;busy=true;save.disabled=true;try{await api('/email/messages/'+encodeURIComponent(message.id)+'/link','PATCH',{leadId:Number(choice.value)});detailsCache.delete(message.id);dialog.close();if(root&&!root.hidden)await load(false,false,true);if(currentLead)await refreshLeadPanel();report('E-mail vinculado ao lead.');window.dispatchEvent(new Event('crm:lead-updated'));}catch(error){tell(status,error.message,true);}finally{busy=false;save.disabled=false;}};
}
function contactFromMessage(message){
 const ownAddresses=new Set(state.accounts.map(account=>matchedEmail(account.email)).filter(Boolean));
 const candidates=message?.direction==='out'?message.to:message?.from;
 const contact=(Array.isArray(candidates)?candidates:candidates?[candidates]:[]).find(value=>{const address=matchedEmail(plainAddress(value));return address&&!ownAddresses.has(address);});
 const email=plainAddress(contact).trim();const name=typeof contact==='object'&&typeof contact.name==='string'?contact.name.trim():'';
 return {email,name:name&&name.toLowerCase()!==email.toLowerCase()?name:email.split('@')[0].replace(/[._-]+/g,' ').trim()};
}
async function openCreateLeadDialog(message){
 await currentSession();if(!canCreateLead())return;if(createLeadDialog?.open){createLeadDialog.focus();return;}
 const archived=message.archived===true||message.syntheticInbound===true;
 if(archived&&!message.canCreateLeadArchived)return;
 const contact=contactFromMessage(message),dialog=newDialog('Criar lead deste e-mail','Transforme esta conversa em uma oportunidade com o histórico já vinculado.','em-create-lead-dialog');createLeadDialog=dialog;
 const form=el('form',undefined,'em-dialog-body');form.id='email-create-lead-form';form.dataset.permission='email.view leads.create';const status=el('p',undefined,'em-dialog-feedback');status.hidden=true;status.setAttribute('role','status');
 const name=input('text','Nome da pessoa ou empresa');name.id='email-create-lead-name';name.required=true;name.maxLength=100;name.autocomplete='name';name.value=contact.name.slice(0,100);
 const email=input('email','pessoa@empresa.com.br');email.id='email-create-lead-email';email.required=true;email.maxLength=254;email.autocomplete='email';email.value=archived?matchedEmail(contact.email):contact.email;
 const pipeline=select([['','Usar as regras de entrada']],'Funil do novo lead');pipeline.id='email-create-lead-pipeline';
 const guide=el('p',archived?'O contato será criado no funil padrão, com esta mensagem no histórico.':'O e-mail ficará no histórico deste contato. Por padrão, as regras de origem escolhem o funil comercial.','em-create-lead-guide');
 const grid=el('div',undefined,'em-grid');grid.append(field('Nome *',name),field('E-mail *',email));const footer=el('div',undefined,'em-dialog-footer'),save=button('Criar lead e vincular e-mail',null,'em-button em-primary');save.type='submit';save.id='email-create-lead-submit';footer.append(button('Cancelar',()=>dialog.close(),'em-button em-secondary'),save);
 const linkExisting=button('Vincular a um lead existente',()=>{dialog.close();void openLinkDialog(message);},'em-button em-secondary');linkExisting.hidden=true;
 form.append(guide,status,grid);if(!archived)form.append(field('Funil comercial',pipeline,'Mantenha a seleção automática ou escolha o funil desta oportunidade.'));
 form.append(linkExisting,footer);dialog.append(form);dialog.showModal();name.focus();let busy=false;
 if(!archived)void api('/workspace-context').then(context=>{if(!dialog.open)return;const pipelines=Array.isArray(context)?[]:context.pipelines||[];for(const value of pipelines.filter(value=>value.active!==false)){const option=el('option',value.name);option.value=value.id;pipeline.append(option);}}).catch(()=>{if(dialog.open)pipeline.closest('label')?.append(el('small','A lista de funis não está disponível agora. A seleção automática continua seguindo as regras salvas.'));});
 form.onsubmit=async event=>{event.preventDefault();if(busy||!canCreateLead()||!form.reportValidity())return;if(!name.value.trim()){name.setCustomValidity('Informe o nome do lead.');name.reportValidity();name.setCustomValidity('');return;}
  const accessGeneration=emailAccessGeneration;
  const currentDialog=()=>accessGeneration===emailAccessGeneration&&dialog.open&&createLeadDialog===dialog;
  busy=true;save.disabled=true;save.textContent='Criando contato…';tell(status);linkExisting.hidden=true;
  try{const payload={name:name.value.trim(),email:email.value.trim(),...(pipeline.value&&{pipelineId:pipeline.value})};const result=await api('/email/messages/'+encodeURIComponent(message.id)+'/create-lead','POST',payload);if(!currentDialog())return;const lead=result.lead;if(!Number.isSafeInteger(lead?.id)||lead.id<1)throw new Error('O servidor não confirmou o contato. Atualize o histórico antes de tentar novamente.');
   detailsCache.delete(message.id);if(result.message)state.messages=state.messages.map(value=>value.id===message.id?{...value,...result.message}:value);dialog.close();if(linkDialog?.open)linkDialog.close();report(result.created===false?'Contato existente localizado e e-mail vinculado ao histórico.':'Lead criado e e-mail vinculado ao histórico.');window.dispatchEvent(new Event('crm:email-updated'));window.dispatchEvent(new Event('crm:lead-updated'));
   if(accessGeneration===emailAccessGeneration&&!composeDialog?.open&&(can('leads.view')||can('inbox.view'))&&window.crmOpenLead){try{await window.crmOpenLead(lead.id);}catch{if(accessGeneration===emailAccessGeneration)report('O contato foi salvo. Abra o lead no pipeline para acompanhar o histórico.');}}
  }catch(error){if(!currentDialog())return;tell(status,error.message,true);linkExisting.hidden=!(error.status===409&&canLinkLead());}
  finally{busy=false;if(save.isConnected){save.disabled=false;save.textContent='Criar lead e vincular e-mail';}}
 };
}

function ensureLeadPanel(container){
 const conversation=container?.nodeType===1?container:$('conversation');if(!conversation)return null;const host=conversation.querySelector('#lead-related')||conversation;let activity=host.querySelector('.lead-activity-panel');if(!activity){activity=el('div',undefined,'lead-activity-panel');host.append(activity);}let panel=$('lead-email-panel');if(panel&&!activity.contains(panel))panel.remove();panel=$('lead-email-panel')||el('section',undefined,'lead-email-panel');panel.id='lead-email-panel';panel.dataset.permission='email.view';panel.setAttribute('aria-label','Histórico de e-mails do lead');if(!panel.parentElement)activity.append(panel);leadPanel=panel;return panel;
}
async function refreshLeadPanel(){
 const lead=currentLead,request=++leadEpoch;if(!lead||!leadPanel||!can('email.view')){if(leadPanel)leadPanel.hidden=true;return;}leadController?.abort();leadController=new AbortController();const signal=leadController.signal;leadPanel.hidden=false;leadPanel.setAttribute('aria-busy','true');
 try{const raw=await api('/email/messages?'+new URLSearchParams({leadId:String(lead.id),limit:'50',page:'1'}),'GET',undefined,{signal});const result=normalizeMessages(raw);if(request!==leadEpoch||currentLead?.id!==lead.id)return;leadArchiveOnly=result.archiveOnly===true;lastLeadRefresh=Date.now();const marker=JSON.stringify([lead.id,lead.email,can('email.send'),result]);if(leadPanel.dataset.marker===marker)return;leadPanel.dataset.marker=marker;leadPanel.replaceChildren();const heading=el('header',undefined,'lead-email-heading'),copy=el('div');copy.append(symbol('mail'),el('h3','E-mails'),badge(String(result.total),'blue'));heading.append(copy);if((!result.archiveOnly||raw.syntheticOutbound)&&can('email.send'))heading.append(action('Enviar e-mail','send',()=>openComposer({lead}),'em-button em-secondary'));leadPanel.append(heading);
  if(!lead.email)leadPanel.append(el('p','Cadastre o e-mail nos dados do lead para associar os próximos recebimentos com precisão.','lead-email-hint'));
  if(!result.messages.length){leadPanel.append(el('p','Nenhum e-mail arquivado para este lead. As mensagens recebidas e enviadas aparecerão aqui.','lead-email-empty'));return;}
  const list=el('div',undefined,'lead-email-threads');for(const thread of threadsFor(result.messages)){const details=el('details',undefined,'lead-email-thread'),summary=el('summary'),text=el('div');text.append(el('strong',thread.latest.subject||'Sem assunto'),el('span',addressText(thread.latest.direction==='in'?thread.latest.from:thread.latest.to)));summary.append(symbol('mail'),text,el('time',shortDate(thread.latest.date)),thread.latest.outbound?statusBadge(thread.latest):badge(thread.messages.length>1?thread.messages.length+' e-mails':thread.latest.direction==='in'?'Recebido':'Enviado'));const body=el('div',undefined,'lead-email-thread-body');details.append(summary,body);let loaded=false;details.ontoggle=async()=>{if(!details.open||loaded)return;body.replaceChildren(el('p','Abrindo o histórico…','em-loading'));try{const messages=await Promise.all(thread.messages.map(message=>fullMessage(message,{signal})));if(request!==leadEpoch||currentLead?.id!==lead.id||!body.isConnected)return;body.replaceChildren(...messages.map(messageCard));const reply=replyCandidate(messages,result.archiveOnly);if(reply)body.append(action('Responder','send',()=>openComposer({lead,message:reply}),'em-button em-secondary'));loaded=true;}catch(error){if(error.name!=='AbortError')body.replaceChildren(el('p',error.message,'em-inline-error'));}};list.append(details);}leadPanel.append(list);if(result.hasMore){const more=button('Ver o histórico completo',()=>{filter={...filter,leadId:lead.id,leadName:lead.name,search:'',unmatched:false};if(search)search.value='';selectedThread='';openEmailCenter();},'em-button em-quiet');leadPanel.append(more);}
 }catch(error){if(error.name==='AbortError'||request!==leadEpoch)return;leadPanel.replaceChildren(el('h3','E-mails'),el('p',error.message,'em-inline-error'),button('Tentar novamente',refreshLeadPanel,'em-button em-secondary'));}finally{if(request===leadEpoch)leadPanel?.removeAttribute('aria-busy');}
}
export async function openEmailCenter(){
 const opening=++openEpoch;init();await currentSession();if(opening!==openEpoch||!can('email.view'))return;root.hidden=false;document.body.classList.add('email-studio-open');document.dispatchEvent(new CustomEvent('crm:workspace-open',{detail:{id:'email-workspace',title:'E-mails'}}));clearInterval(refreshTimer);await load(true);if(opening!==openEpoch||root.hidden)return;refreshTimer=setInterval(()=>{if(!root.hidden&&!document.hidden&&!composeDialog?.open&&!editorDialog?.open&&!linkDialog?.open&&!createLeadDialog?.open)void load();},45000);
}
export function closeEmailCenter(){
 openEpoch++;
 if(root)root.hidden=true;
 document.body.classList.remove('email-studio-open');
 clearInterval(refreshTimer);clearTimeout(searchTimer);
 if(!leadArchiveOnly||!currentLead)clearTimeout(archiveRefreshTimer);
 readerFocusRequest=refreshedListFocus=undefined;selectedThread='';
 controller?.abort();readController?.abort();epoch++;readerEpoch++;
 detailsCache.clear();state={...state,messages:[],total:0,hasMore:false};
 threadList?.replaceChildren();reader?.replaceChildren();
}
window.openEmailCenter=openEmailCenter;window.closeEmailCenter=closeEmailCenter;window.crmComposeEmail=openComposer;
document.addEventListener('crm:lead-open',async event=>{const pending=++leadOpenEpoch,lead=event.detail?.lead;await currentSession();if(pending!==leadOpenEpoch||!lead||!can('email.view'))return;const same=currentLead?.id===lead.id&&leadPanel?.isConnected;if(!same&&currentLead&&composeDialog?.open&&composeDialog.dataset.leadId===String(currentLead.id))composeDialog.close();currentLead=lead;if(same){if(composeDialog?.open||editorDialog?.open||linkDialog?.open||createLeadDialog?.open)return;clearTimeout(leadRefreshTimer);leadRefreshTimer=setTimeout(()=>{if(currentLead?.id===lead.id&&!composeDialog?.open)void refreshLeadPanel();},Math.max(200,2000-(Date.now()-lastLeadRefresh)));return;}clearTimeout(leadRefreshTimer);leadEpoch++;leadController?.abort();ensureLeadPanel(event.detail?.container);if(leadPanel)delete leadPanel.dataset.marker;await refreshLeadPanel();});
document.addEventListener('crm:lead-closed',()=>{if(currentLead&&composeDialog?.open&&composeDialog.dataset.leadId===String(currentLead.id))composeDialog.close();currentLead=undefined;leadOpenEpoch++;leadEpoch++;clearTimeout(leadRefreshTimer);leadController?.abort();leadPanel?.remove();leadPanel=undefined;detailsCache.clear();});
document.addEventListener('crm:workspace-open',event=>{if(event.detail?.id!=='email-workspace')closeEmailCenter();});
document.addEventListener('crm:permissions-changed',async()=>{
 emailAccessGeneration++;
 controller?.abort();readController?.abort();leadController?.abort();epoch++;readerEpoch++;leadEpoch++;
 detailsCache.clear();readerFocusRequest=refreshedListFocus=undefined;selectedThread='';state={accounts:[],messages:[],total:0,page:1,hasMore:false,archiveOnly:state.archiveOnly};
 threadList?.replaceChildren();reader?.replaceChildren();
 if(leadPanel){leadPanel.replaceChildren();delete leadPanel.dataset.marker;}
 for(const dialog of [accountDialog,editorDialog,composeDialog,linkDialog,createLeadDialog])if(dialog?.open)dialog.close();
 await currentSession();
 if(!can('email.view')){closeEmailCenter();leadPanel?.remove();leadPanel=undefined;return;}
 if(root&&!root.hidden)void load(true);if(currentLead)void refreshLeadPanel();
});
window.addEventListener('crm:email-updated',()=>{detailsCache.clear();if(root&&!root.hidden)void load(false,false,true);if(currentLead)void refreshLeadPanel();});
document.addEventListener('crm:archived-email-updated',()=>{
 const openArchive=state.archiveOnly&&root&&!root.hidden;
 const openLeadArchive=leadArchiveOnly&&leadPanel?.isConnected;
 if(!openArchive&&!openLeadArchive)return;
 detailsCache.clear();
 if(openArchive){
   const active=document.activeElement;
   if(threadList.contains(active))refreshedListFocus={key:active.dataset.threadKey,from:active};
   else rememberReaderFocus(active);
   controller?.abort();readController?.abort();epoch++;readerEpoch++;threadList.replaceChildren();reader.replaceChildren();
   state={...state,messages:[],total:0,hasMore:false};loadMore.hidden=true;
 }
 if(openLeadArchive){leadController?.abort();leadEpoch++;leadPanel.replaceChildren();delete leadPanel.dataset.marker;}
 clearTimeout(archiveRefreshTimer);
 archiveRefreshTimer=setTimeout(()=>{
  if(state.archiveOnly&&root&&!root.hidden)void load(false,false,true);
  if(leadArchiveOnly&&currentLead&&leadPanel?.isConnected)void refreshLeadPanel();
 },180);
});
