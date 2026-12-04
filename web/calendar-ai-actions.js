import { icon } from './icons.js';

const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;};
const button=(label,handler,cls='cai-button')=>{const node=el('button',label,cls);node.type='button';node.onclick=handler;return node;};
let dialog,serial=0,user;
const can=permission=>Boolean(window.crmAccess?.can?.(permission)||user?.permissions?.includes(permission));
const allowed=()=>['ai.manage','integrations.manage','calendar.manage'].every(can);
const field=(label,control,help)=>{const node=el('div',undefined,'cai-field'),caption=el('label',label);control.id||='cai-control-'+(++serial);caption.htmlFor=control.id;node.append(caption,control);if(help){const hint=el('small',help);hint.id=control.id+'-help';control.setAttribute('aria-describedby',hint.id);node.append(hint);}return node;};
const select=(entries,value)=>{const node=el('select');for(const[id,label]of entries){const option=el('option',label);option.value=id;node.append(option);}if(value!==undefined)node.value=value;return node;};
async function api(path,method='GET',body){const response=await fetch('/api'+path,{method,credentials:'same-origin',cache:'no-store',...(body!==undefined?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});const value=await response.json().catch(()=>null);if(!response.ok)throw new Error(value?.error||'Não foi possível configurar a ação de agenda.');return value;}
const report=(node,message='',error=false)=>{node.textContent=message;node.hidden=!message;node.dataset.error=String(error);};
const providerLabel=calendar=>({google:'Google Agenda',microsoft:'Microsoft Outlook',connector:'Agenda conectada',local:'Agenda local do CRM'}[calendar.provider]||'Agenda do CRM');

export async function openCalendarAiActions(options={}){
 user=window.crmAccess?.user?.()||window.crmSessionUser?.()||await window.crmSessionReady;
 if(!allowed()){document.dispatchEvent(new CustomEvent('crm:access-denied',{detail:{message:'Gerenciar IA, integrações e agendas é necessário para configurar estas ações.'}}));return;}
 if(dialog?.open){dialog.focus();return;}
 // O evento close é assíncrono. Remova a instância fechada antes de reutilizar os IDs.
 dialog?.remove();
 const current=el('dialog',undefined,'cai-dialog');dialog=current;current.setAttribute('aria-labelledby','cai-title');
 const header=el('header',undefined,'cai-header'),copy=el('div'),title=el('h2',options.actionId?'A agenda que este agente pode usar':'Sua agenda, pronta para o agente');title.id='cai-title';copy.append(el('p','AÇÕES COM AGENDA','cai-eyebrow'),title,el('p','Escolha uma agenda do CRM e o que a IA pode fazer. Ela usa a conexão já autorizada.','cai-copy'));
 const close=button('×',()=>current.close(),'cai-close');close.setAttribute('aria-label','Fechar configuração de agenda');header.append(copy,close);current.append(header);
 const body=el('div',undefined,'cai-body'),feedback=el('p',undefined,'cai-feedback');feedback.hidden=true;feedback.setAttribute('role','status');body.append(feedback,el('p','Carregando suas agendas…','cai-copy'));current.append(body);document.body.append(current);current.addEventListener('close',()=>{current.remove();if(dialog===current)dialog=undefined;});current.showModal();
 try{
  const [raw,actionRaw]=await Promise.all([api('/calendars'),options.actionId?api('/ai/actions/'+encodeURIComponent(options.actionId)):Promise.resolve(null)]);if(!current.open)return;
  const previous=actionRaw?.action||actionRaw;
  if(previous&&!previous.nativeKind)throw new Error('Esta ação usa uma integração personalizada. Abra a configuração avançada do agente.');
  const calendars=(Array.isArray(raw)?raw:raw?.calendars||[]).filter(calendar=>calendar.active!==false&&(calendar.ownerUserId===user.id||can('calendar.view_team')));
  body.replaceChildren(feedback);
  if(!calendars.length){body.append(el('h3','Conecte uma agenda para começar.'),el('p','Você pode autorizar Google ou Microsoft e escolher a agenda que vai receber os compromissos.','cai-copy'));const connect=button('Conectar uma agenda',()=>{current.close();void window.openIntegrationConnectCenter?.({service:'calendar'});},'cai-button cai-primary');body.append(connect,button('Ver agendas do CRM',()=>{current.close();void window.openCalendarCenter?.();}));return;}
  const form=el('form',undefined,'cai-form'),calendar=select(calendars.map(item=>[item.id,item.name+' · '+providerLabel(item)]),previous?.calendarId||(calendars.some(item=>item.id===options.calendarId)?options.calendarId:calendars[0].id));calendar.required=true;calendar.id='cai-calendar';
  const kind=select([['both','Consultar horários e agendar'],['calendar_availability','Somente consultar horários'],['calendar_book','Somente agendar após confirmação']],previous?.nativeKind||'both');kind.id='cai-kind';kind.disabled=Boolean(previous);kind.required=true;
  const label=el('input');label.type='text';label.value=previous?.title||'';label.maxLength=100;label.id='cai-name';label.placeholder='Opcional: nome para identificar a ação';
  const note=el('p',undefined,'cai-note');
  const change=()=>{const selected=calendars.find(item=>item.id===calendar.value);note.textContent=selected?.provider==='local'?'Esta agenda registra compromissos no CRM. Ela não cria uma sala externa nem envia convites por conta própria.':'A agenda conectada confirma o compromisso. Convites e links dependem dos recursos disponíveis no provedor.';if(selected?.writable===false&&kind.value!=='calendar_availability')report(feedback,'Esta agenda permite apenas consulta. Escolha “Somente consultar horários”.',true);else report(feedback);};calendar.onchange=change;kind.onchange=change;change();
  form.append(field('Agenda autorizada',calendar),field('O que o agente pode fazer',kind),...(previous?[field('Nome da ação',label)]:[]),note);
  const confirmation=el('div',undefined,'cai-safety');confirmation.append(icon('shield'),el('p','Agendamentos exigem uma confirmação explícita do cliente. No teste do agente e da automação, estas ações são simuladas e não reservam horários reais.'));
  form.append(confirmation);
  let enabled;if(previous){enabled=el('input');enabled.type='checkbox';enabled.checked=previous.enabled!==false;const active=el('label',undefined,'cai-check');active.append(enabled,el('span','Disponibilizar esta ação'));form.append(active);}
  const footer=el('footer',undefined,'cai-footer'),controls=el('div',undefined,'cai-controls'),save=button(previous?'Salvar ação':'Criar ações para a IA',undefined,'cai-button cai-primary');save.type='submit';controls.append(button('Cancelar',()=>current.close()),save);footer.append(controls);form.append(footer);body.append(form);
  if(previous){const remove=button('Excluir ação',async()=>{if(!confirm('Excluir esta ação? Os agentes deixam de executá-la.'))return;remove.disabled=true;try{await api('/ai/actions/'+encodeURIComponent(previous.id),'DELETE');document.dispatchEvent(new CustomEvent('crm:calendar-ai-actions-created',{detail:{actions:[],removedId:previous.id}}));current.close();}catch(error){report(feedback,error.message,true);}finally{remove.disabled=false;}},'cai-button cai-danger');footer.prepend(remove);}
  form.onsubmit=async event=>{event.preventDefault();if(!form.reportValidity())return;const selected=calendars.find(item=>item.id===calendar.value);if(selected?.writable===false&&kind.value!=='calendar_availability'){report(feedback,'Esta agenda permite apenas consulta.',true);return;}save.disabled=true;save.setAttribute('aria-busy','true');report(feedback);
   try{const result=previous?await api('/ai/actions/'+encodeURIComponent(previous.id),'PATCH',{nativeKind:previous.nativeKind,calendarId:calendar.value,title:label.value.trim()||previous.title,enabled:enabled.checked}):await api('/ai/calendar-actions','POST',{calendarId:calendar.value,kind:kind.value});const actions=result?.actions||[result?.action||result].filter(Boolean);document.dispatchEvent(new CustomEvent('crm:calendar-ai-actions-created',{detail:{actions}}));
    body.replaceChildren(el('h3',previous?'Ação atualizada.':'Suas ações estão prontas.'),el('p','Selecione as ações no painel do agente e salve o agente para autorizar seu uso.','cai-copy'));const list=el('ul',undefined,'cai-result-list');for(const item of actions)list.append(el('li',item.title||item.name||'Ação de agenda'));body.append(list,button('Concluir',()=>current.close(),'cai-button cai-primary'));
   }catch(error){report(feedback,error.message,true);}finally{save.disabled=false;save.removeAttribute('aria-busy');}
  };calendar.focus();
 }catch(error){body.replaceChildren(feedback);report(feedback,error.message,true);body.append(button('Fechar',()=>current.close()));}
}

function mount(){
 const toolbar=document.querySelector('#agents-workspace .agent-actions-toolbar');if(!toolbar||toolbar.querySelector('[data-calendar-ai-launch]')||!allowed())return;
 const launch=button('Usar agenda conectada',()=>void openCalendarAiActions(),'agents-secondary');launch.dataset.calendarAiLaunch='true';launch.dataset.permission='ai.manage integrations.manage calendar.manage';toolbar.append(launch);
}
let scheduled=false;const schedule=()=>{if(scheduled)return;scheduled=true;queueMicrotask(()=>{scheduled=false;mount();});};
new MutationObserver(records=>{if(records.some(record=>[...record.addedNodes].some(node=>node.nodeType===1)))schedule();}).observe(document.body,{childList:true,subtree:true});
document.addEventListener('crm:workspace-open',schedule);document.addEventListener('crm:access-ready',()=>{user=window.crmAccess?.user?.()||window.crmSessionUser?.();schedule();});document.addEventListener('crm:permissions-changed',event=>{user=event.detail?.user;if(dialog?.open)dialog.close();document.querySelectorAll('[data-calendar-ai-launch]').forEach(node=>node.remove());schedule();});
window.openCalendarAiActions=openCalendarAiActions;
void Promise.resolve(window.crmSessionReady).then(value=>{user=value||window.crmSessionUser?.();schedule();});
