import { hydrateIcons } from './icons.js';
const el=id=>document.getElementById(id);
hydrateIcons();
for(const item of document.querySelectorAll('.nav-item')) item.title=item.textContent.trim();
const exitStudios = () => {
 for(const item of document.querySelectorAll('.nav-item'))item.setAttribute('aria-current','false');
 window.closeAgentStudio?.();
 window.closeDashboard?.();
 window.closeTeamCenter?.();
 window.closeEmailCenter?.();window.closeTaskCenter?.();window.closeCalendarCenter?.();window.closeCompanyCenter?.();window.closeAdsConversionsCenter?.();window.closeIntegrationConnectCenter?.();
 const workflows=document.getElementById('workflows-workspace');
 if(workflows)workflows.hidden=true;
 document.body.classList.remove('workflow-studio-open','agent-studio-open','crm-studio-open','team-studio-open');
};
document.addEventListener('crm:exit-studios',exitStudios);
const navigateAutomation = (ai=false) => {
 exitStudios();
 if(ai) window.openAgentStudio?.();
 else window.openWorkflowStudio?.();
};
el('nav-ai').onclick=()=>navigateAutomation(true);
el('nav-ads-conversions').onclick=()=>{exitStudios();window.openAdsConversionsCenter?.();};
el('open-automation').onclick=()=>navigateAutomation();
el('explore-automation').onclick=()=>navigateAutomation();
for(const id of ['nav-inbox','nav-board','nav-native'])el(id).addEventListener('click',exitStudios,{capture:true});
document.addEventListener('crm:workspace-open',event=>{
 const {id,title}=event.detail||{};
 if(!id)return;
 document.body.classList.add('crm-studio-open');
 for(const panelId of ['agents-workspace','workflows-workspace','dashboard-workspace','team-workspace','email-workspace','tasks-workspace','calendar-workspace','company-workspace','ads-conversions-workspace','integration-connect-workspace']){
  const panel=document.getElementById(panelId);
  if(panel)panel.hidden=panelId!==id;
 }
 if(id!=='agents-workspace')document.body.classList.remove('agent-studio-open');
 el('section-name').textContent=title||'Workspace';
 for(const item of document.querySelectorAll('.nav-item'))item.setAttribute('aria-current','false');
 const activeNav={'agents-workspace':'nav-ai','dashboard-workspace':'nav-dashboard','team-workspace':'nav-team','email-workspace':'nav-email','tasks-workspace':'nav-tasks','calendar-workspace':'nav-calendar','company-workspace':'nav-company','ads-conversions-workspace':'nav-ads-conversions','integration-connect-workspace':'nav-integrations'}[id]||'open-automation';el(activeNav)?.setAttribute('aria-current','page');
});
el('empty-connect').onclick=()=>el('channel-cta').click();
function tryDemo(){
 el('nav-inbox').click();
 el('channel-filter').value='demo';el('channel-filter').dispatchEvent(new Event('change'));
 el('demo-button').click();
}
el('try-demo').onclick=tryDemo;
el('help-demo').onclick=()=>{el('help-dialog').close();tryDemo();};
el('nav-resources').onclick=()=>window.openSavedReplies?.();
el('focus-search').onclick=()=>el('lead-search').focus();
document.querySelector('.search kbd').textContent=/Mac|iPhone|iPad/.test(navigator.userAgent)?'⌘ K':'Ctrl K';
document.addEventListener('keydown',event=>{
 if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){
  if(document.querySelector('dialog[open]'))return;
  event.preventDefault();el('lead-search').focus();
 }
});
const integrations=el('integrations-dialog'),help=el('help-dialog');
[integrations,help].forEach(dialog=>dialog.querySelector('.close').onclick=()=>dialog.close());
el('nav-integrations').onclick=()=>{exitStudios();window.openIntegrationConnectCenter?.();};
window.openAdvancedIntegrations=()=>integrations.showModal();
el('open-help').onclick=()=>help.showModal();
el('integration-connect').onclick=()=>{integrations.close();el('channel-button').click();};
el('integration-ai').onclick=()=>{integrations.close();navigateAutomation(true);};
help.querySelectorAll('[data-setup]').forEach(button=>button.onclick=()=>{
 help.close();
 if(button.dataset.setup==='channel')el('channel-button').click();
 else navigateAutomation(button.dataset.setup==='ai');
});
const syncConnection=()=>{
 el('integration-wa-status').textContent=el('channel-pill').textContent;
 const connected=el('channel-dot').dataset.state==='online';
 const live=document.querySelector('.live-label');
 const isSandbox=el('channel-filter').value==='demo';
 live.dataset.state=isSandbox?'demo':connected?'online':'offline';
 live.lastChild.textContent=isSandbox?' Teste':connected?' Conectado':' Offline';
 const hasLeads=Number(el('metric-total').textContent)>0;
 const sandbox=el('channel-filter').value==='demo';
 el('empty-connect').hidden=sandbox;
 el('chat-empty').querySelector('h2').innerHTML=hasLeads?'Cada conversa é<br>uma nova oportunidade.':'Seu próximo negócio<br>começa com um “olá”.';
 el('chat-empty').querySelector(':scope > p').textContent=hasLeads?'Selecione um contato ao lado para acompanhar o histórico e continuar a conversa.':sandbox?'Crie uma conversa de teste para conhecer o Inbox. Nenhuma mensagem será enviada ao WhatsApp.':connected?'Seu WhatsApp está conectado. As conversas aparecerão assim que o histórico for sincronizado.':'Conecte seu WhatsApp para reunir suas conversas, cuidar de cada lead e deixar o resto fluir.';
};
new MutationObserver(syncConnection).observe(el('channel-pill'),{childList:true,subtree:true,characterData:true});
new MutationObserver(syncConnection).observe(el('metric-total'),{childList:true});
el('channel-filter').addEventListener('change',syncConnection);
syncConnection();
// Close only when the pointer falls outside the dialog surface.
for(const dialog of document.querySelectorAll('dialog')){
 dialog.addEventListener('click',event=>{
  if(event.target!==dialog)return;
  const bounds=dialog.getBoundingClientRect();
  if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)dialog.close();
 });
}

for(const tab of document.querySelectorAll('[data-auto-tab="ai-section"]'))tab.addEventListener('click',()=>{
 el('automation-dialog').close();navigateAutomation(true);
});

el('nav-dashboard').onclick=()=>{exitStudios();window.openDashboard?.();};
el('nav-accounts').onclick=()=>window.openAccountCenter?.('workspaces');
el('workspace-menu').onclick=()=>window.openAccountCenter?.('workspaces');
el('user-menu').onclick=()=>window.openAccountCenter?.('users');
for(const id of ['channel-button','channel-cta','empty-connect'])el(id).onclick=()=>window.openAccountCenter?.('channels');
el('integration-connect').onclick=()=>{integrations.close();window.openAccountCenter?.('channels');};

el('nav-team').onclick=()=>{exitStudios();window.openTeamCenter?.();};
for(const [id,open]of [['nav-email','openEmailCenter'],['nav-tasks','openTaskCenter'],['nav-calendar','openCalendarCenter'],['nav-company','openCompanyCenter']])el(id).onclick=()=>{exitStudios();window[open]?.();};
document.dispatchEvent(new Event('crm:navigation-ready'));

// Menu em gaveta nas telas estreitas: abre pelo botão do topo, fecha com Esc, sobreposição ou ao escolher um item.
{
 const toggle=el('nav-toggle'),close=el('nav-close'),side=el('sidebar'),backdrop=el('nav-backdrop');
 const narrow=window.matchMedia('(max-width: 960px)');
 const isOpen=()=>document.body.classList.contains('nav-open');
 const focusables=()=>[...side.querySelectorAll('button:not([disabled]),a[href],input,select,[tabindex]:not([tabindex="-1"])')].filter(node=>!node.closest('[hidden]')&&node.offsetParent!==null);
 const setOpen=(open,{restore=true}={})=>{
  if(open===isOpen())return;
  document.body.classList.toggle('nav-open',open);
  toggle.setAttribute('aria-expanded',String(open));
  toggle.setAttribute('aria-label',open?'Fechar menu de navegação':'Abrir menu de navegação');
  backdrop.hidden=!open;
  if(open)(side.querySelector('[aria-current=page]')||focusables()[0])?.focus();
  else if(restore)toggle.focus();
 };
 toggle?.addEventListener('click',()=>setOpen(!isOpen()));
 close?.addEventListener('click',()=>setOpen(false));
 backdrop?.addEventListener('click',()=>setOpen(false));
 side?.addEventListener('click',event=>{if(isOpen()&&event.target.closest('button:not(.nav-close)'))setOpen(false,{restore:false});});
 document.addEventListener('keydown',event=>{
  if(!isOpen())return;
  if(event.key==='Escape'){event.preventDefault();setOpen(false);return;}
  if(event.key==='Tab'){
   const list=focusables();if(!list.length)return;
   const first=list[0],last=list[list.length-1];
   if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
   else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
  }
 });
 narrow.addEventListener('change',()=>{if(!narrow.matches)setOpen(false,{restore:false});});
}
