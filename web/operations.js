import { icon } from './icons.js';
let fieldSerial=0;

const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;};
const button=(label,fn,cls='ops-button')=>{const node=el('button',label,cls);node.type='button';node.onclick=fn;return node;};
const field=(label,control,help)=>{const node=el('div',undefined,'ops-field'),caption=el('label',label);if(control.matches('input,select,textarea,button')){control.id||='ops-field-'+(++fieldSerial);caption.htmlFor=control.id;}node.append(caption,control);if(help){const note=el('small',help);note.id=(control.id||'ops-description-'+(++fieldSerial))+'-help';control.setAttribute('aria-describedby',note.id);node.append(note);}return node;};
const input=(type='text',value='',placeholder='')=>{const node=el('input');node.type=type;node.value=value??'';node.placeholder=placeholder;return node;};
const textarea=(value='',placeholder='',rows=4)=>{const node=el('textarea');node.value=value??'';node.placeholder=placeholder;node.rows=rows;node.maxLength=8000;return node;};
const select=(options,value='')=>{const node=el('select');for(const [id,label]of options){const option=el('option',label);option.value=id;node.append(option);}node.value=value??'';return node;};
const svgPaths={calendar:'M4 5h16v16H4z M8 3v4 M16 3v4 M4 10h16 M8 14h.01 M12 14h.01 M16 14h.01',clock:'M12 7v6l4 2 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',bell:'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9 M10 21h4',refresh:'M20 7v5h-5 M4 17v-5h5 M6 7a7 7 0 0 1 12-2l2 3 M18 17a7 7 0 0 1-12 2l-2-3',download:'M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5',file:'M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8 M8 17h6',video:'M3 6h12v12H3z M15 10l6-4v12l-6-4',list:'M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01',building:'M4 21V5l8-3 8 3v16 M8 8h1 M15 8h1 M8 12h1 M15 12h1 M10 21v-5h4v5',upload:'M12 17V3 m-5 5 5-5 5 5 M4 15v6h16v-6'};
const glyph=(name,cls='')=>{const wrap=el('span',undefined,cls);const svg=icon(svgPaths[name]?'messages':name);if(svgPaths[name])svg.querySelector('path').setAttribute('d',svgPaths[name]);wrap.append(svg);return wrap;};
const action=(label,name,fn,cls='ops-button')=>{const node=button('',fn,cls);node.append(glyph(name),document.createTextNode(label));return node;};
const badge=(label,tone='neutral')=>{const node=el('span',label,'ops-badge');node.dataset.tone=tone;return node;};
const array=(raw,key)=>Array.isArray(raw)?raw:Array.isArray(raw?.[key])?raw[key]:[];
const unwrap=(raw,key)=>raw?.[key]??raw;
const can=cap=>window.crmAccess?.can(cap)??Boolean(me?.permissions?.includes(cap));
const safeDate=value=>{const parsed=new Date(value);return Number.isNaN(parsed.valueOf())?null:parsed;};
const dateTime=value=>safeDate(value)?.toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'})||'Data indisponível';
const dateOnly=value=>safeDate(value)?.toLocaleDateString('pt-BR',{day:'2-digit',month:'short',year:'numeric'})||'—';
const localInput=value=>{const date=safeDate(value)||new Date();return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);};
function zonedInput(value,zone){const date=safeDate(value)||new Date();try{const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date).map(part=>[part.type,part.value]));return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;}catch{return localInput(value);}}
function zonedDate(value,zone){if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))return null;const [year,month,day,hour,minute]=value.split(/[-T:]/).map(Number),target=Date.UTC(year,month-1,day,hour,minute);let instant=target;for(let index=0;index<4;index++){const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(instant)).map(part=>[part.type,part.value]));const observed=Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day),Number(parts.hour),Number(parts.minute)),difference=target-observed;if(!difference)break;instant+=difference;}return zonedInput(instant,zone)===value?new Date(instant):null;}
const dayKey=value=>{const date=safeDate(value)||new Date();return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;};
const monday=value=>{const date=new Date(value);date.setHours(0,0,0,0);date.setDate(date.getDate()-((date.getDay()+6)%7));return date;};
const size=value=>value<1024?`${value} B`:value<1048576?`${Math.ceil(value/1024)} KB`:`${(value/1048576).toFixed(1)} MB`;
const taskStatuses={open:'A fazer',in_progress:'Em andamento',done:'Concluída',cancelled:'Cancelada'};
const priorities={low:'Baixa',normal:'Normal',high:'Alta',urgent:'Urgente'};
const syncLabels={local:'Agenda do CRM',synced:'Sincronizado',uncertain:'Confirmar na agenda',failed:'Falha na integração'};
const panels=new Map(),dialogs=new Set(),transcriptViews=new Set();
let me,context={members:[],leads:[]},contextAt=0,taskTimer,alertTimer,calendarTimer,leadEpoch=0,leadController,openedLead,notified=new Set(),browserAlerts=false;
const tasksState={tasks:[],alerts:[],suggestions:[],search:'',filter:'open',scope:'mine',assignee:'',fromDay:'',untilDay:'',epoch:0,permissionEpoch:0,archiveOnly:false};
const calendarState={calendars:[],events:[],selected:'',date:new Date(),view:window.matchMedia('(max-width:600px)').matches?'list':'month',epoch:0,permissionEpoch:0};
const companyState={profile:{},files:[],tab:'business',dirty:false,epoch:0,archiveOnly:false,storage:null,profileWritable:false,filesWritable:false};

async function api(path,method='GET',body,signal,headers={}){
  const response=await fetch('/api'+path,{method,cache:'no-store',credentials:'same-origin',signal,
    ...(body!==undefined?{headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)}:{headers})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok){const error=new Error(data.error||'Não foi possível concluir esta ação. Tente novamente.');error.status=response.status;error.code=data.code;throw error;}return data;
}
async function session(){me=window.crmAccess?.user?.()||window.crmSessionUser?.()||await window.crmSessionReady;if(!me)throw new Error('Entre novamente para continuar.');return me;}
async function loadContext(force=false){
 if(!force&&Date.now()-contextAt<30000)return context;
 try{
   const raw=await api('/workspace-context');
   context={members:array(raw,'members'),leads:array(raw,'leads'),taskArchive:raw.taskArchive===true,
    taskAlertsArchived:raw.taskAlertsArchived===true,taskWrite:raw.taskWrite===true,calendarArchive:raw.calendarArchive===true,calendarWrite:raw.calendarWrite===true,calendarEventWrite:raw.calendarEventWrite===true,meetingArchive:raw.meetingArchive===true};
   const alertButton=document.getElementById('ops-alert-button');
   if(alertButton)alertButton.hidden=context.taskArchive&&!context.taskAlertsArchived;
   contextAt=Date.now();
 }catch{context={members:me?[{id:me.id,name:me.name||me.email}]:[],leads:[],taskArchive:context.taskArchive,
   taskAlertsArchived:context.taskAlertsArchived,taskWrite:context.taskWrite,calendarArchive:context.calendarArchive,calendarWrite:context.calendarWrite,calendarEventWrite:context.calendarEventWrite,meetingArchive:context.meetingArchive};}
 return context;
}
function info(node,text='',error=false){node.textContent=text;node.hidden=!text;node.dataset.error=String(error);}
function notify(section,text='',error=false){const panel=panels.get(section);if(panel)info(panel.feedback,text,error);}
function empty(title,copy,control){const node=el('div',undefined,'ops-empty');node.append(glyph('sparkles','ops-empty-symbol'),el('h3',title),el('p',copy));if(control)node.append(control);return node;}
function notice(text,name='help'){const node=el('div',undefined,'ops-note');node.append(glyph(name),el('p',text));return node;}
function optionsLeads(selected){return [['','Sem lead vinculado'],...context.leads.map(lead=>[String(lead.id),lead.name+(lead.email?' · '+lead.email:'')]),...(selected&&!context.leads.some(lead=>String(lead.id)===String(selected))?[[String(selected),'Lead vinculado']]:[])];}
function optionsMembers(selected){const members=[...context.members];if(me&&!members.some(person=>person.id===me.id))members.unshift({id:me.id,name:me.name||me.email});return [...members.map(person=>[person.id,person.name||person.email||'Integrante']),...(selected&&!members.some(person=>person.id===selected)?[[selected,'Responsável anterior']]:[])];}
function leadName(id){return context.leads.find(lead=>Number(lead.id)===Number(id))?.name||'Lead vinculado';}
function memberName(id){return context.members.find(person=>person.id===id)?.name||(id===me?.id?me.name||'Você':'Integrante da equipe');}
function linkLead(id){return button(leadName(id),()=>window.crmOpenLead?.(Number(id)),'ops-link');}
function createPanel(key,title){
  if(panels.has(key))return panels.get(key);
  const root=el('section',undefined,'ops-workspace');root.id=key+'-workspace';root.hidden=true;root.setAttribute('aria-labelledby',key+'-title');
  const header=el('header',undefined,'ops-page-header'),heading=el('div');const h1=el('h1',title);h1.id=key+'-title';heading.append(h1);const actions=el('div',undefined,'ops-header-actions');header.append(heading,actions);
  const feedback=el('p',undefined,'ops-feedback');feedback.hidden=true;feedback.setAttribute('role','status');const content=el('div',undefined,'ops-content');root.append(header,feedback,content);(document.querySelector('.workspace')||document.body).append(root);
  const value={root,header,heading,actions,feedback,content};panels.set(key,value);return value;
}
function openSection(key,title){for(const [other,panel]of panels)panel.root.hidden=other!==key;document.dispatchEvent(new CustomEvent('crm:workspace-open',{detail:{id:key+'-workspace',title}}));}
function closeSection(key){const panel=panels.get(key);if(panel)panel.root.hidden=true;}
function modal(title,copy,cls=''){
  const panel=el('dialog',undefined,'ops-dialog '+cls);const heading=el('header',undefined,'ops-dialog-header'),text=el('div');const id='ops-dialog-'+Math.random().toString(36).slice(2);const h2=el('h2',title);h2.id=id;text.append(h2);if(copy)text.append(el('p',copy));const close=action('','x',()=>panel.close(),'ops-icon-button');close.setAttribute('aria-label','Fechar');heading.append(text,close);panel.append(heading);panel.setAttribute('aria-labelledby',id);dialogs.add(panel);document.body.append(panel);panel.addEventListener('close',()=>{dialogs.delete(panel);panel.querySelectorAll('input[type=password]').forEach(node=>node.value='');panel.remove();});panel.addEventListener('click',event=>{if(event.target!==panel)return;const box=panel.getBoundingClientRect();if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)panel.close();});return panel;
}
function footer(panel,form,label='Salvar',onCancel){const group=el('div',undefined,'ops-dialog-footer');const status=el('p',undefined,'ops-feedback');status.hidden=true;status.setAttribute('role','status');const actions=el('div',undefined,'ops-dialog-actions'),save=button(label,undefined,'ops-primary');save.type='submit';if(form?.id)save.setAttribute('form',form.id);actions.append(button('Cancelar',()=>{onCancel?.();panel.close();},'ops-secondary'),save);group.append(status,actions);panel.append(group);return {save,status};}
function stat(label,value,copy,name,tone='blue'){const card=el('article',undefined,'ops-stat');const text=el('div');text.append(el('span',label),el('strong',String(value)),el('small',copy));card.append(text,glyph(name,'ops-stat-symbol'));card.dataset.tone=tone;return card;}
function setBusy(node,busy){node.disabled=busy;node.setAttribute('aria-busy',String(busy));}
function safeMeetingUrl(value){try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password?url.href:null;}catch{return null;}}
async function fileData(file){if(!file||!file.size||file.size>8*1024*1024)throw new Error('Selecione um arquivo de até 8 MB.');return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(new Error('Não foi possível ler o arquivo.'));reader.readAsDataURL(file);});}

// Tasks and due alerts.
export async function openTaskCenter(){
  await session();await loadContext();const panel=createPanel('tasks','Tarefas da equipe');
  panel.actions.replaceChildren(action('Alertas','bell',openAlerts,'ops-secondary'),action('Nova tarefa','check',()=>taskEditor(),'ops-primary'));panel.actions.lastChild.dataset.permission='tasks.create';
  panel.actions.children[0].hidden=context.taskArchive&&!context.taskAlertsArchived;
  panel.actions.children[1].hidden=context.taskArchive&&!context.taskWrite;
  openSection('tasks','Tarefas da equipe');await loadTasks();clearInterval(taskTimer);taskTimer=setInterval(()=>{if(!panel.root.hidden&&!document.hidden)void loadTasks(true);},60000);
}
export function closeTaskCenter(){closeSection('tasks');clearInterval(taskTimer);clearTimeout(tasksState.searchTimer);}
function archivedTaskFilter(){
  const query=new URLSearchParams({status:['open','today'].includes(tasksState.filter)?'active':tasksState.filter});
  if(tasksState.scope==='mine')query.set('mine','1');
  else if(tasksState.assignee)query.set('assigneeId',tasksState.assignee);
  if(tasksState.search.trim())query.set('search',tasksState.search.trim());
  if(tasksState.filter==='today'){
    const start=new Date(),end=new Date();start.setHours(0,0,0,0);end.setHours(24,0,0,0);
    query.set('from',start.toISOString());query.set('until',end.toISOString());
  }else{
    if(tasksState.fromDay)query.set('from',new Date(tasksState.fromDay+'T00:00:00').toISOString());
    if(tasksState.untilDay){
      const end=new Date(tasksState.untilDay+'T00:00:00');
      end.setDate(end.getDate()+1);query.set('until',end.toISOString());
    }
  }
  return '?'+query;
}
async function loadTasks(silent=false){
  const panel=panels.get('tasks');if(!panel||!can('tasks.view'))return;const epoch=++tasksState.epoch;if(!silent){notify('tasks');panel.content.setAttribute('aria-busy','true');}
  try{
    await loadContext();
    const mode=context.taskArchive||tasksState.archiveOnly;
    const result=await api('/tasks'+(mode?archivedTaskFilter():'')),archiveOnly=result.archiveOnly===true;
    let alerts=[];
    if(!archiveOnly||context.taskAlertsArchived){
      try{alerts=array(await api('/task-alerts'),'alerts');}
      catch(error){if(!mode)throw error;}
    }
    if(epoch!==tasksState.epoch)return;
    tasksState.archiveOnly=archiveOnly;tasksState.tasks=array(result,'tasks');tasksState.alerts=alerts;
    panel.actions.children[0].hidden=archiveOnly&&!context.taskAlertsArchived;
    panel.actions.children[1].hidden=archiveOnly||!can('tasks.create');
    renderTasks();updateAlertBadge(alerts);
  }
  catch(error){if(epoch===tasksState.epoch){
    notify('tasks',error.message,true);
    if(error.code==='OPERATION_TASK_ARCHIVE_LIMIT'||context.taskArchive){
      tasksState.archiveOnly=!context.taskWrite;tasksState.tasks=[];renderTasks();
    }
    else if(!tasksState.tasks.length)panel.content.replaceChildren(empty('Não foi possível carregar as tarefas','Tente novamente para consultar os compromissos da equipe.',button('Tentar novamente',()=>loadTasks(),'ops-secondary')));
  }}
  finally{if(epoch===tasksState.epoch)panel.content.removeAttribute('aria-busy');}
}
function ownTask(task){return task.assigneeId===me?.id||task.ownerUserId===me?.id||task.createdBy===me?.id;}
function canEditTask(task){
 const editableArchive=context.taskWrite&&/^[a-f0-9-]{36}$/.test(task.id);
 return (!task.archived||editableArchive)&&(can('tasks.manage')||can('tasks.create')&&ownTask(task));
}
function taskInScope(task){return tasksState.scope==='team'||(context.taskArchive?ownTask(task):task.assigneeId===me?.id);}
function saveTask(path,method,payload,commandId){
 return api(path,method,payload,undefined,context.taskWrite?{'Idempotency-Key':commandId||crypto.randomUUID()}:undefined);
}
function updateTaskStatus(task,status){
 return saveTask('/tasks/'+encodeURIComponent(task.id),'PATCH',context.taskWrite?{status,version:task.version}:{status});
}
function taskMatches(task){
  const query=tasksState.search.trim().toLocaleLowerCase('pt-BR');
  const active=!['done','cancelled'].includes(task.status);
  const dueDay=task.dueAt?dayKey(task.dueAt):'';
  const byStatus={open:active,today:active&&dueDay===dayKey(new Date()),overdue:active&&Date.parse(task.dueAt)<Date.now(),done:task.status==='done'};
  const withinDates=tasksState.filter==='today'||((!tasksState.fromDay||dueDay>=tasksState.fromDay)&&(!tasksState.untilDay||(dueDay&&dueDay<=tasksState.untilDay)));
  return (!query||[task.title,task.description,task.assigneeName||memberName(task.assigneeId)].join(' ').toLocaleLowerCase('pt-BR').includes(query))
    &&taskInScope(task)&&(tasksState.scope==='mine'||!tasksState.assignee||task.assigneeId===tasksState.assignee)
    &&(byStatus[tasksState.filter]??true)&&withinDates;
}
function renderTasks(){
  const panel=panels.get('tasks');
  if(!panel)return;
  const {content}=panel,prior=document.activeElement;
  const focusId=content.contains(prior)?prior.id:'';
  const selection=prior?.type==='search'?[prior.selectionStart,prior.selectionEnd]:null;
  const wasOpen=content.querySelector('#task-date-filters')?.open;
  const summaryOpen=content.querySelector('#task-summary')?.open;
  const oldFrom=content.querySelector('#task-from')?.value,oldUntil=content.querySelector('#task-until')?.value;
  const showTeam=can('tasks.view_team')||(context.taskArchive&&can('tasks.manage'));
  if(!showTeam)tasksState.scope='mine';
  const list=el('div',undefined,'ops-task-list');
  list.id='ops-task-list';
  const main=el('section',undefined,'ops-panel');
  const toolbar=el('div',undefined,'ops-toolbar');
  const scopes=el('div',undefined,'ops-segmented');
  scopes.setAttribute('role','group');scopes.setAttribute('aria-label','Escopo das tarefas');
  for(const [value,label] of [['mine','Minhas tarefas'],...(showTeam?[['team','Toda a equipe']]:[])]){
    const tab=button(label,()=>{tasksState.scope=value;if(context.taskArchive)void loadTasks();else renderTasks();});
    tab.id='task-scope-'+value;tab.setAttribute('aria-pressed',String(tasksState.scope===value));scopes.append(tab);
  }
  const search=input('search',tasksState.search,'Buscar tarefa ou responsável');
  search.id='task-search';search.setAttribute('aria-label','Buscar tarefas');
  const status=select([['open','Em aberto'],['today','Vencem hoje'],['overdue','Atrasadas'],['done','Concluídas'],['all','Todos os status']],tasksState.filter);
  status.id='task-status-filter';status.setAttribute('aria-label','Status das tarefas');
  const filters=el('div',undefined,'ops-filter-controls');
  filters.append(search,status);
  function filterChanged(){
    renderTaskRows(list);
    if(context.taskArchive){
      clearTimeout(tasksState.searchTimer);
      ++tasksState.epoch;
      tasksState.searchTimer=setTimeout(()=>{if(!panel.root.hidden)void loadTasks(true);},220);
    }
  }
  search.oninput=()=>{tasksState.search=search.value;filterChanged();};
  if(tasksState.scope==='team'){
    const assignee=select([['','Todos os responsáveis'],...optionsMembers()],tasksState.assignee);
    assignee.id='task-assignee-filter';assignee.setAttribute('aria-label','Responsável pela tarefa');
    assignee.onchange=()=>{tasksState.assignee=assignee.value;filterChanged();};filters.append(assignee);
  }
  const dates=el('details',undefined,'ops-date-filters');dates.id='task-date-filters';dates.open=Boolean(wasOpen);
  const summary=el('summary');summary.id='task-date-summary';
  const range=el('form',undefined,'ops-date-range');
  const from=input('date',wasOpen?oldFrom:tasksState.fromDay),until=input('date',wasOpen?oldUntil:tasksState.untilDay);
  from.id='task-from';until.id='task-until';
  const apply=button('Aplicar filtros',undefined,'ops-secondary');apply.type='submit';
  const clear=button('Limpar prazo',()=>{from.value=until.value='';until.setCustomValidity('');range.requestSubmit();},'ops-quiet');
  function showPeriod(){
    from.disabled=until.disabled=apply.disabled=clear.disabled=tasksState.filter==='today';
    const format=value=>value.split('-').reverse().join('/');
    summary.textContent=tasksState.filter==='today'?'Prazo · hoje':tasksState.fromDay||tasksState.untilDay
      ?['Prazo',tasksState.fromDay?'de '+format(tasksState.fromDay):'',tasksState.untilDay?'até '+format(tasksState.untilDay):''].filter(Boolean).join(' '):'Filtrar por prazo';
  }
  status.onchange=()=>{tasksState.filter=status.value;showPeriod();filterChanged();};
  from.oninput=()=>until.setCustomValidity('');until.oninput=()=>until.setCustomValidity('');
  range.onsubmit=event=>{
    event.preventDefault();
    if(from.value&&until.value&&from.value>until.value){until.setCustomValidity('O prazo final precisa ser igual ou posterior ao inicial.');until.reportValidity();return;}
    tasksState.fromDay=from.value;tasksState.untilDay=until.value;dates.open=false;showPeriod();summary.focus();filterChanged();
  };
  range.append(field('Prazo a partir de',from),field('Prazo até',until),apply,clear);
  dates.append(summary,range);showPeriod();
  const count=el('span',undefined,'ops-result-count');count.id='task-result-count';count.setAttribute('role','status');
  toolbar.append(scopes,filters,dates,count); main.append(toolbar,list);content.replaceChildren();
  if(tasksState.archiveOnly)content.append(notice('Histórico de tarefas. Edição aguarda migração.','shield'));
  content.append(main);renderTaskRows(list);
  if(!context.taskArchive){
    const own=tasksState.tasks.filter(taskInScope),active=own.filter(task=>!['done','cancelled'].includes(task.status));
    const details=el('details',undefined,'ops-task-summary');details.id='task-summary';details.open=Boolean(summaryOpen);
    const label=el('summary','Resumo das tarefas');label.id='task-summary-label';
    const stats=el('div',undefined,'ops-stats');
    stats.append(stat('Em aberto',active.length,'No escopo selecionado','check'),stat('Vencem hoje',active.filter(t=>dayKey(t.dueAt)===dayKey(new Date())).length,'No dia atual','calendar','amber'),
      stat('Prazo vencido',active.filter(t=>Date.parse(t.dueAt)<Date.now()).length,'Tarefas ativas','clock','red'),stat('Concluídas',own.filter(t=>t.status==='done').length,'No escopo selecionado','check','green'));
    details.append(label,stats);content.append(details);
  }
  const restored=focusId&&document.getElementById(focusId);
  if(restored&&content.contains(restored)){restored.focus({preventScroll:true});if(selection)restored.setSelectionRange(...selection);}
}
function renderTaskRows(list){
  list.replaceChildren();
  const tasks=tasksState.tasks.filter(taskMatches).sort((a,b)=>Date.parse(a.dueAt)-Date.parse(b.dueAt));
  const count=document.getElementById('task-result-count');if(count)count.textContent=tasks.length===1?'1 tarefa':tasks.length+' tarefas';
  if(!tasks.length){
    list.append(empty('Nenhuma tarefa neste recorte','Consulte outro status, escopo ou prazo.'));return;
  }
  for(const task of tasks){const row=el('article',undefined,'ops-task-row');row.dataset.overdue=String(!['done','cancelled'].includes(task.status)&&Date.parse(task.dueAt)<Date.now());const done=input('checkbox');done.checked=task.status==='done';done.disabled=!canEditTask(task)||task.status==='cancelled';done.setAttribute('aria-label',(done.checked?'Reabrir':'Concluir')+' tarefa '+task.title);done.onchange=async()=>{setBusy(done,true);try{await updateTaskStatus(task,done.checked?'done':'open');await loadTasks(true);await refreshLeadActivities();}catch(error){done.checked=!done.checked;notify('tasks',error.message,true);}finally{setBusy(done,false);}};
    const copy=el('div',undefined,'ops-task-copy');const title=button(task.title,()=>taskEditor(task),'ops-task-title');title.id='task-open-'+task.id;done.id='task-check-'+task.id;copy.append(title);const meta=el('div',undefined,'ops-task-meta');meta.append(el('span',task.assigneeName||memberName(task.assigneeId)),el('span','Prazo: '+dateTime(task.dueAt)));if(task.leadId)meta.append(linkLead(task.leadId));copy.append(meta);if(task.description)copy.append(el('p',task.description,'ops-task-description'));const tags=el('div',undefined,'ops-task-tags');tags.append(badge(priorities[task.priority]||'Normal',['urgent','high'].includes(task.priority)?'amber':'neutral'),badge(taskStatuses[task.status]||task.status,task.status==='done'?'green':row.dataset.overdue==='true'?'red':'blue'));row.append(done,copy,tags,action('','chevrons',()=>taskEditor(task),'ops-icon-button'));row.lastChild.setAttribute('aria-label','Abrir tarefa '+task.title);list.append(row);}
}
async function taskEditor(task,defaults={}){
  const permissionEpoch=tasksState.permissionEpoch;
  await session();await loadContext();
  if(permissionEpoch!==tasksState.permissionEpoch)return;
  if(task?.archived){
    try{
      const raw=await api('/tasks?'+new URLSearchParams({id:task.id}));
      if(permissionEpoch!==tasksState.permissionEpoch)return;
      [task]=array(raw,'tasks');
      if(!task)return notify('tasks','Tarefa indisponível para este acesso.',true);
    }catch(error){if(permissionEpoch===tasksState.permissionEpoch)notify('tasks',error.message,true);return;}
  }
  const editing=Boolean(task),writable=editing?canEditTask(task):can('tasks.create');const panel=modal(editing?'Um próximo passo bem definido.':'Crie o próximo passo.','Responsável, prazo e contexto para que nada fique pelo caminho.','ops-task-dialog');panel.dataset.permission=editing?'tasks.view':'tasks.create';const form=el('form',undefined,'ops-form');form.id='ops-task-form';const value={...defaults,...task};
  const title=input('text',value.title||'','Ex.: Retomar proposta com o cliente');title.id='task-title';title.required=true;title.maxLength=180;const description=textarea(value.description,'Inclua o objetivo e o que precisa ser entregue.',3);description.id='task-description';description.maxLength=4000;const due=input('datetime-local',localInput(value.dueAt||new Date(Date.now()+86400000)));due.id='task-due';due.required=true;
  const assignee=select(optionsMembers(value.assigneeId),value.assigneeId||me.id);assignee.id='task-assignee';if(!can('tasks.manage')){assignee.value=value.assigneeId||me.id;assignee.disabled=true;}const lead=select(optionsLeads(value.leadId),value.leadId?String(value.leadId):'');lead.id='task-lead';const priority=select(Object.entries(priorities),value.priority||'normal');priority.id='task-priority';const status=select(Object.entries(taskStatuses),value.status||'open');status.id='task-status';const minutes=input('number',value.alertMinutes??15);minutes.id='task-alert-minutes';minutes.min='0';minutes.max='10080';minutes.step='1';const grid=el('div',undefined,'ops-form-grid');grid.append(field('Responsável *',assignee),field('Prazo de execução *',due),field('Prioridade',priority),field('Status',status),field('Lead vinculado',lead),field('Avisar antes do prazo (minutos)',minutes,'Os alertas ficam no CRM. O navegador pode avisar enquanto o painel estiver aberto.'));
  const statusOnly=context.taskWrite&&editing&&task.ownerUserId!==me.id&&!can('tasks.manage');
  form.append(field('O que precisa acontecer? *',title),field('Detalhes da tarefa',description),grid);
  if(!writable||statusOnly){
    for(const control of form.querySelectorAll('input,textarea,select'))if(!writable||control!==status)control.disabled=true;
    form.append(notice(statusOnly?'Você pode atualizar o status desta tarefa.':'Você pode consultar esta tarefa. A edição depende das permissões de gestão ou da responsabilidade pelo item.','shield'));
  }
  panel.append(form);const {save,status:feedback}=footer(panel,form,editing?'Salvar tarefa':'Criar tarefa');save.hidden=!writable;
  let pending;
  form.onsubmit=async event=>{
    event.preventDefault();
    if(!writable||!form.reportValidity())return;
    const parsed=safeDate(due.value);
    if(!statusOnly&&!parsed)return info(feedback,'Informe um prazo válido.',true);
    const payload=statusOnly?{status:status.value,version:task.version}:{
      title:title.value.trim(),description:description.value.trim(),dueAt:parsed.toISOString(),assigneeId:assignee.value,
      leadId:lead.value?(context.taskWrite?lead.value:Number(lead.value)):null,priority:priority.value,status:status.value,
      alertMinutes:Number(minutes.value),...(context.taskWrite&&editing&&{version:task.version}),
      ...(!context.taskWrite&&defaults.suggestionKey&&{suggestionKey:defaults.suggestionKey})
    };
    const fingerprint=JSON.stringify(payload);
    if(context.taskWrite&&pending?.fingerprint!==fingerprint)pending={fingerprint,key:crypto.randomUUID()};
    setBusy(save,true);
    try{
      await saveTask('/tasks'+(editing?'/'+encodeURIComponent(task.id):''),editing?'PATCH':'POST',payload,pending?.key);
      panel.close();if(panels.has('tasks'))await loadTasks(true);await refreshLeadActivities();
    }catch(error){info(feedback,error.message,true);}
    finally{setBusy(save,false);}
  };
  panel.showModal();if(!title.disabled)title.focus();
}
async function enableBrowserAlerts(){if(!('Notification'in window))return;const permission=await Notification.requestPermission();browserAlerts=permission==='granted';if(panels.has('tasks'))renderTasks();if(!browserAlerts)notify('tasks','Os alertas continuam disponíveis dentro do CRM. O navegador não liberou as notificações.');}
function updateAlertBadge(alerts){const unread=alerts.filter(alert=>!alert.readAt),node=document.getElementById('ops-alert-count');if(node){node.textContent=String(unread.length);node.hidden=!unread.length;}const nav=document.getElementById('nav-tasks');if(nav)nav.dataset.pending=String(unread.length);if(browserAlerts&&Notification.permission==='granted')for(const alert of unread){if(alert.archived||notified.has(alert.id))continue;notified.add(alert.id);new Notification('Follow Leadz CRM · Prazo de tarefa',{body:alert.message,tag:alert.id});}}
async function pollAlerts(){if(!me||!can('tasks.view')||document.hidden)return;const permissionEpoch=tasksState.permissionEpoch;await loadContext();if((context.taskArchive&&!context.taskAlertsArchived)||permissionEpoch!==tasksState.permissionEpoch)return;try{const raw=await api('/task-alerts');if(permissionEpoch!==tasksState.permissionEpoch)return;tasksState.alerts=array(raw,'alerts');updateAlertBadge(tasksState.alerts);}catch{}}
function installAlertButton(){if(document.getElementById('ops-alert-button'))return;const container=document.querySelector('.topbar-actions');if(!container)return;const node=action('','bell',openAlerts,'icon-button ops-alert-button');node.id='ops-alert-button';node.hidden=context.taskArchive&&!context.taskAlertsArchived;node.dataset.permission='tasks.view';node.setAttribute('aria-label','Alertas de tarefas');const count=el('span','0','ops-alert-count');count.id='ops-alert-count';count.hidden=true;node.append(count);container.prepend(node);}
async function openAlerts(){await loadContext();if((context.taskArchive&&!context.taskAlertsArchived)||!can('tasks.view'))return;const panel=modal('Alertas de tarefas','Vencimentos e pendências das suas tarefas.','ops-alert-dialog');const body=el('div',undefined,'ops-dialog-body');body.append(el('p','Consultando os alertas…','ops-muted'));panel.append(body);panel.showModal();try{const raw=await api('/task-alerts');if(!panel.open)return;tasksState.alerts=array(raw,'alerts');updateAlertBadge(tasksState.alerts);body.replaceChildren();if('Notification'in window&&!raw.archiveOnly){const enable=button(browserAlerts?'Alertas do navegador ativados':'Ativar alertas no navegador',async()=>{await enableBrowserAlerts();enable.disabled=browserAlerts;if(browserAlerts)enable.textContent='Alertas do navegador ativados';},'ops-secondary');enable.disabled=browserAlerts;body.append(enable);}if(!tasksState.alerts.length){body.append(raw.archiveOnly?empty('Nenhum alerta no arquivo','Os alertas históricos aparecem aqui.'):empty('Nenhum alerta pendente.','Quando um prazo estiver próximo ou vencer, o aviso aparecerá aqui.'));return;}for(const alert of tasksState.alerts){const row=el('article',undefined,'ops-alert-row');row.dataset.read=String(Boolean(alert.readAt));row.append(glyph(alert.type==='overdue'?'clock':'bell'),el('div'));const copy=row.lastChild;copy.append(el('strong',alert.type==='overdue'?'Prazo vencido':'Prazo se aproximando'),el('p',alert.message),el('small',alert.dueAt?'Prazo: '+dateTime(alert.dueAt):'Prazo indisponível'));if(!alert.archived&&!alert.readAt)row.append(button('Marcar como lido',async event=>{event.currentTarget.disabled=true;try{await api('/task-alerts/'+encodeURIComponent(alert.id),'PATCH',{read:true});alert.readAt=new Date().toISOString();row.dataset.read='true';event.currentTarget.remove();updateAlertBadge(tasksState.alerts);}catch(error){info(copy.appendChild(el('p')),error.message,true);}},'ops-quiet'));body.append(row);}}catch(error){body.replaceChildren(notice(error.message));}}

// Calendar, events and meeting history.
const canWriteCalendar=()=>can('calendar.manage')&&(!context.calendarArchive||context.calendarEventWrite);
const canWriteAgenda=()=>can('calendar.manage')&&(!context.calendarArchive||context.calendarWrite);
export async function openCalendarCenter(){await session();await loadContext();const panel=createPanel('calendar','Agenda e reuniões');panel.actions.replaceChildren(action('Minhas agendas','plug',calendarConnections,'ops-secondary'));panel.actions.firstChild.dataset.permission='calendar.view';if(canWriteCalendar()){const create=action('Nova reunião','calendar',()=>eventEditor(),'ops-primary');create.dataset.permission='calendar.manage';panel.actions.append(create);}openSection('calendar','Agenda e reuniões');await loadCalendar();clearInterval(calendarTimer);calendarTimer=setInterval(()=>{if(!panel.root.hidden&&!document.hidden)void loadCalendar(true);},60000);}
export function closeCalendarCenter(){closeSection('calendar');clearInterval(calendarTimer);}
function calendarRange(){let start,end;if(calendarState.view==='month'){start=monday(new Date(calendarState.date.getFullYear(),calendarState.date.getMonth(),1));end=new Date(start);end.setDate(end.getDate()+42);}else if(calendarState.view==='week'){start=monday(calendarState.date);end=new Date(start);end.setDate(end.getDate()+7);}else{start=new Date(calendarState.date);start.setHours(0,0,0,0);end=new Date(start);end.setDate(end.getDate()+60);}return {from:start.toISOString(),to:end.toISOString()};}
async function loadCalendar(silent=false){
  const panel=panels.get('calendar');
  if(!panel||!can('calendar.view'))return;
  const epoch=++calendarState.epoch;
  if(!silent){notify('calendar');panel.content.setAttribute('aria-busy','true');}
  try{
    await loadContext();
    const query=new URLSearchParams(calendarRange());
    if(calendarState.selected)query.set('calendarId',calendarState.selected);
    const [calendars,events]=await Promise.allSettled([api('/calendars'),api('/calendar-events?'+query)]);
    if(epoch!==calendarState.epoch)return;
    calendarState.calendars=calendars.status==='fulfilled'?array(calendars.value,'calendars'):[];
    calendarState.events=events.status==='fulfilled'?array(events.value,'events'):[];
    const failure=[calendars,events].find(result=>result.status==='rejected');
    if(failure?.reason.status===401||failure?.reason.status===403){
      calendarState.calendars=[];
      calendarState.events=[];
    }
    renderCalendar();
    notify('calendar',failure?.reason.message||'',Boolean(failure));
  }finally{
    if(epoch===calendarState.epoch)panel.content.removeAttribute('aria-busy');
  }
}
function meetingDateTime(value,zone){try{return new Intl.DateTimeFormat('pt-BR',{timeZone:zone||Intl.DateTimeFormat().resolvedOptions().timeZone,day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'short'}).format(new Date(value));}catch{return dateTime(value);}}
function eventColor(event){return calendarState.calendars.find(calendar=>calendar.id===event.calendarId)?.color||'#2463f4';}
function eventsOn(date){const start=new Date(date);start.setHours(0,0,0,0);const end=new Date(start);end.setDate(end.getDate()+1);return calendarState.events.filter(event=>event.status!=='cancelled'&&Date.parse(event.start)<end.getTime()&&Date.parse(event.end)>start.getTime()).sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));}
function calendarPeriodLabel(){
  if(calendarState.view==='month')return calendarState.date.toLocaleDateString('pt-BR',{month:'long',year:'numeric'});
  const {from,to}=calendarRange(),end=new Date(Date.parse(to)-1);
  const format=date=>date.toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit',year:'numeric'});
  return format(new Date(from))+' – '+format(end);
}
function renderCalendar(){
  const {content}=panels.get('calendar'),focused=content.contains(document.activeElement)?document.activeElement.id:'';
  const toolbar=el('div',undefined,'ops-calendar-toolbar'),period=el('div',undefined,'ops-calendar-period');
  const previous=action('','arrow',()=>moveCalendar(-1),'ops-icon-button ops-back'),next=action('','arrow',()=>moveCalendar(1),'ops-icon-button');
  previous.id='calendar-previous';previous.setAttribute('aria-label','Período anterior');
  next.id='calendar-next';next.setAttribute('aria-label','Próximo período');
  const today=button('Hoje',()=>{calendarState.date=new Date();void loadCalendar();},'ops-secondary');today.id='calendar-today';
  period.append(previous,today,next,el('h2',calendarPeriodLabel()));
  const filters=el('div',undefined,'ops-filter-controls');
  const calendar=select([['','Todas as agendas'],...calendarState.calendars.filter(item=>item.active!==false).map(item=>[item.id,item.name])],calendarState.selected);
  calendar.id='calendar-select';calendar.setAttribute('aria-label','Selecionar agenda');
  calendar.onchange=()=>{calendarState.selected=calendar.value;void loadCalendar();};
  const views=el('div',undefined,'ops-segmented');views.setAttribute('role','group');views.setAttribute('aria-label','Visualização da agenda');
  for(const [value,label] of [['month','Mês'],['week','Semana'],['list','Lista']]){
    const tab=button(label,()=>{calendarState.view=value;void loadCalendar();});
    tab.id='calendar-view-'+value;tab.setAttribute('aria-pressed',String(calendarState.view===value));views.append(tab);
  }
  filters.append(views,calendar);toolbar.append(period,filters);
  content.replaceChildren(toolbar);
  const restoreFocus=()=>{if(focused)document.getElementById(focused)?.focus({preventScroll:true});};
  if(context.calendarArchive)content.append(notice('Compromissos arquivados disponíveis para consulta.','calendar'));
  if(!calendarState.calendars.length){
    const add=canWriteAgenda()?button(context.calendarArchive?'Criar agenda':'Criar primeira agenda',()=>calendarEditor(),'ops-primary'):null;
    content.append(empty('Nenhuma agenda disponível',add?'Crie uma agenda para organizar os compromissos da equipe.':'As agendas compartilhadas com você aparecem aqui.',add));restoreFocus();return;
  }
  const main=el('section',undefined,'ops-panel ops-calendar-main');
  main.append(calendarState.view==='list'?eventList(calendarState.events):calendarGrid(calendarState.view==='week'));
  content.append(main,el('p','Fuso da visualização · '+(Intl.DateTimeFormat().resolvedOptions().timeZone||'horário local'),'ops-calendar-zone'));
  restoreFocus();
}
function moveCalendar(direction){
  const date=new Date(calendarState.date);
  if(calendarState.view==='month'){date.setDate(1);date.setMonth(date.getMonth()+direction);}
  else date.setDate(date.getDate()+direction*(calendarState.view==='week'?7:60));
  calendarState.date=date;void loadCalendar();
}
function calendarGrid(week){const wrapper=el('div',undefined,'ops-calendar-grid-wrap'),head=el('div',undefined,'ops-calendar-weekdays');for(const day of ['Seg','Ter','Qua','Qui','Sex','Sáb','Dom'])head.append(el('span',day));wrapper.append(head);const grid=el('div',undefined,'ops-calendar-grid');grid.dataset.week=String(week);const start=week?monday(calendarState.date):monday(new Date(calendarState.date.getFullYear(),calendarState.date.getMonth(),1));for(let index=0;index<(week?7:42);index++){const date=new Date(start);date.setDate(date.getDate()+index);const day=el('section',undefined,'ops-calendar-day');day.dataset.today=String(dayKey(date)===dayKey(new Date()));day.dataset.otherMonth=String(date.getMonth()!==calendarState.date.getMonth());const number=canWriteCalendar()?button(String(date.getDate()),()=>eventEditor(undefined,{start:date}),'ops-calendar-day-number'):el('span',String(date.getDate()),'ops-calendar-day-number');if(canWriteCalendar())number.setAttribute('aria-label','Criar reunião em '+dateOnly(date));day.append(number);const events=eventsOn(date);for(const event of events.slice(0,week?12:3)){const item=button('',()=>eventDetails(event),'ops-calendar-event');item.id='calendar-event-'+dayKey(date)+'-'+event.id;item.style.setProperty('--event-color',eventColor(event));item.append(el('span',safeDate(event.start)?.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})||''),el('strong',event.title));item.title=event.title+' · '+dateTime(event.start);day.append(item);}if(events.length>(week?12:3))day.append(button('+'+(events.length-(week?12:3))+' reuniões',()=>dayEvents(date),'ops-calendar-more'));grid.append(day);}wrapper.append(grid);return wrapper;}
function eventList(events){const list=el('div',undefined,'ops-event-list');const rows=[...events].sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));if(!rows.length){list.append(empty('Nenhum compromisso neste período.',context.calendarArchive?'Escolha outro período para consultar o arquivo.':'Agende um encontro para vincular o compromisso e o histórico ao lead.',null));return list;}for(const event of rows){const row=el('article',undefined,'ops-event-row');row.append(glyph('calendar'),el('div'));const copy=row.lastChild;const open=button(event.title,()=>eventDetails(event),'ops-task-title');open.dataset.eventId=event.id;copy.append(open,el('span',dateTime(event.start)+' → '+dateTime(event.end),'ops-event-date'));if(event.leadId)copy.append(linkLead(event.leadId));row.append(badge(event.status==='cancelled'?'Cancelada':syncLabels[event.syncStatus]||'Agendada',event.status==='cancelled'?'red':event.syncStatus==='uncertain'?'amber':'blue'));if(safeMeetingUrl(event.meetingUrl)&&event.status!=='cancelled')row.append(button('Entrar',()=>joinMeeting(event),'ops-secondary'));list.append(row);}return list;}
function eventMiniCard(event){
  const card=el('article',undefined,'ops-event-mini');
  card.style.setProperty('--event-color',eventColor(event));
  card.append(el('span',dateTime(event.start),'ops-event-date'),button(event.title,()=>eventDetails(event),'ops-task-title'));
  if(event.leadId)card.append(linkLead(event.leadId));
  const meta=el('div',undefined,'ops-event-mini-actions');
  meta.append(badge(event.status==='cancelled'?'Cancelada':syncLabels[event.syncStatus]||'Agenda',event.status==='cancelled'?'red':event.syncStatus==='uncertain'?'amber':'neutral'));
  if(event.status!=='cancelled'&&safeMeetingUrl(event.meetingUrl))meta.append(button('Entrar',()=>joinMeeting(event),'ops-link'));
  card.append(meta);return card;
}
function dayEvents(date){const panel=modal('Reuniões de '+dateOnly(date),'Todos os encontros agendados para este dia.');const body=el('div',undefined,'ops-dialog-body');body.append(eventList(eventsOn(date)));panel.append(body);panel.showModal();}
async function eventEditor(event,defaults={}){
  const epoch=calendarState.permissionEpoch;
  await session();await loadContext();
  if(epoch!==calendarState.permissionEpoch||!can('calendar.manage'))return;
  if(!canWriteCalendar()||event?.archived)return event&&eventDetails(event);
  const localOnly=context.calendarArchive===true;
  if(localOnly&&event){
    try{
      const opened=unwrap(await api('/calendar-events/'+encodeURIComponent(event.id)),'event');
      if(epoch!==calendarState.permissionEpoch||!canWriteCalendar())return;
      if(opened.archived||!opened.writable)throw new Error('Compromisso indisponível para edição.');
      event=opened;
    }catch(error){
      if(epoch===calendarState.permissionEpoch)notify('calendar',error.message,true);
      return;
    }
  }
  if(localOnly||!calendarState.calendars.length){
    try{
      const raw=await api('/calendars');
      if(epoch!==calendarState.permissionEpoch)return;
      calendarState.calendars=array(raw,'calendars');
    }catch(error){notify('calendar',error.message,true);return;}
  }
  const availableCalendars=calendarState.calendars.filter(item=>item.active!==false&&(!localOnly||item.writable&&!item.archived));
  if(localOnly&&event&&!availableCalendars.some(item=>item.id===event.calendarId)){
    notify('calendar','A agenda deste compromisso está inativa.',true);
    return;
  }
  if(!availableCalendars.length){
    if(event){notify('calendar','A agenda deste compromisso está inativa.',true);return;}
    return calendarEditor(undefined,()=>eventEditor(event,defaults));
  }const requestId=crypto.randomUUID(),value={...defaults,...event},start=safeDate(value.start)||new Date(Date.now()+3600000),end=safeDate(value.end)||new Date(start.getTime()+1800000);const panel=modal(event?'Ajuste o próximo encontro.':'Reserve espaço para uma boa conversa.','Vincule a reunião ao lead e mantenha o contexto do relacionamento.','ops-event-dialog');panel.dataset.permission='calendar.manage';const form=el('form',undefined,'ops-form');form.id='ops-event-form';const title=input('text',value.title||'','Ex.: Diagnóstico comercial');title.required=true;title.maxLength=180;title.id='event-title';const requestedCalendar=value.calendarId||calendarState.selected;const calendar=select(availableCalendars.map(item=>[item.id,item.name]),availableCalendars.some(item=>item.id===requestedCalendar)?requestedCalendar:availableCalendars[0].id);calendar.id='event-calendar';calendar.required=true;if(localOnly&&event)calendar.disabled=true;const lead=select(optionsLeads(value.leadId),value.leadId?String(value.leadId):'');lead.id='event-lead';const eventZone=value.timezone||calendarState.calendars.find(item=>item.id===calendar.value)?.timezone||'America/Sao_Paulo';const begins=input('datetime-local',zonedInput(start,eventZone)),ends=input('datetime-local',zonedInput(end,eventZone));begins.id='event-start';ends.id='event-end';begins.required=ends.required=true;const timezone=input('text',eventZone);timezone.id='event-timezone';timezone.required=true;const url=input('url',value.meetingUrl||'','https://meet.google.com/… ou link de outra plataforma');url.id='event-meeting-url';const location=input('text',value.location||'','Endereço ou sala de reunião');location.maxLength=500;const attendees=textarea((value.attendees||[]).map(person=>person.email).join(', '),'nome@empresa.com, outra.pessoa@empresa.com',2);attendees.id='event-attendees';const description=textarea(value.description,'Objetivo, pauta ou informações importantes.',3);description.id='event-description';const transcribe=input('checkbox');transcribe.id='event-transcription-requested';transcribe.checked=Boolean(value.transcriptionRequested);const transcribeLabel=el('label',undefined,'ops-inline-check');transcribeLabel.append(transcribe,el('span','Solicitar transcrição ao conector da agenda'));transcribeLabel.append(el('small','O conector precisa implementar essa opção. Pelo navegador, use “Entrar e transcrever” no encontro.'));const grid=el('div',undefined,'ops-form-grid');grid.append(field('Agenda *',calendar),field('Lead vinculado',lead),field('Início *',begins),field('Término *',ends),field('Fuso horário *',timezone,'Os horários acima são interpretados neste fuso, inclusive quando ele difere do horário do navegador.'),field('Local',location));calendar.onchange=()=>{timezone.value=calendarState.calendars.find(item=>item.id===calendar.value)?.timezone||timezone.value;};form.append(field('Nome da reunião *',title),grid,field('Link da reunião',url),field('Participantes',attendees,'Separe os e-mails por vírgula.'),field('Pauta e observações',description));if(!localOnly)form.append(transcribeLabel);lead.onchange=()=>{const selected=context.leads.find(item=>String(item.id)===lead.value);if(selected&&!title.value)title.value='Reunião com '+selected.name;if(selected?.email&&!attendees.value)attendees.value=selected.email;};panel.append(form);const {save,status}=footer(panel,form,event?'Salvar reunião':'Agendar reunião');let writeAttempt;
  form.onsubmit=async submit=>{submit.preventDefault();if(!form.reportValidity())return;let parsedStart,parsedEnd;try{parsedStart=zonedDate(begins.value,timezone.value.trim());parsedEnd=zonedDate(ends.value,timezone.value.trim());}catch{return info(status,'Informe um fuso válido, como America/Sao_Paulo.',true);}if(!parsedStart||!parsedEnd)return info(status,'Confira a data e o horário no fuso escolhido. Esse horário pode não existir em uma transição de horário de verão.',true);if(parsedEnd<=parsedStart)return info(status,'O término precisa ser posterior ao início da reunião.',true);if(url.value&&!safeMeetingUrl(url.value))return info(status,'Use um link HTTPS válido para a reunião.',true);try{new Intl.DateTimeFormat('pt-BR',{timeZone:timezone.value.trim()});}catch{return info(status,'Informe um fuso válido, como America/Sao_Paulo.',true);}const emails=attendees.value.split(/[,;\n]/).map(item=>item.trim()).filter(Boolean);if(emails.some(email=>!/^\S+@\S+\.\S+$/.test(email)))return info(status,'Confira os e-mails dos participantes.',true);setBusy(save,true);try{const payload={title:title.value.trim(),calendarId:calendar.value,leadId:lead.value?(localOnly?lead.value:Number(lead.value)):null,start:parsedStart.toISOString(),end:parsedEnd.toISOString(),timezone:timezone.value.trim(),meetingUrl:url.value.trim(),location:location.value.trim(),attendees:emails.map(email=>({email})),description:description.value.trim(),transcriptionRequested:!localOnly&&transcribe.checked,recordingRequested:!localOnly&&transcribe.checked};if(localOnly&&event)payload.version=event.version;const signature=JSON.stringify(payload);if(!writeAttempt||writeAttempt.signature!==signature)writeAttempt={signature,key:crypto.randomUUID()};if(!event)payload.requestId=localOnly?writeAttempt.key:requestId;const result=unwrap(await api('/calendar-events'+(event?'/'+encodeURIComponent(event.id):''),event?'PATCH':'POST',payload,undefined,localOnly?{'Idempotency-Key':writeAttempt.key}:{}),'event');panel.close();if(panels.has('calendar'))await loadCalendar(true);await refreshLeadActivities();if(result.syncStatus==='uncertain'||result.syncStatus==='failed')notify('calendar','O compromisso ficou pendente de confirmação na agenda externa. Confira o destino antes de repetir.',true);}catch(error){info(status,error.message,true);}finally{setBusy(save,false);}};panel.showModal();title.focus();
}
const publicationLabels = {
  queued:'Aguardando envio para a agenda externa.',
  started:'Aguardando confirmação da agenda externa.',
  confirmed:'Publicação confirmada na agenda externa.',
  uncertain:'Confira o compromisso na agenda externa antes de tentar novamente.',
  paused:'Publicação pausada após a recuperação.',
  cancelled:'O envio foi cancelado antes da confirmação.',
  blocked:'A revisão anterior precisa ser conciliada antes do envio.'
};

function appendPublicationStatus(body,panel,event) {
  if(!Object.hasOwn(publicationLabels,event.publication?.state))return;
  const epoch=calendarState.permissionEpoch,section=el('section',undefined,'ops-transcript-section');
  section.setAttribute('aria-label','Publicação de agenda');
  const status=el('p',publicationLabels[event.publication.state],'ops-feedback');
  status.setAttribute('role','status');
  let controller;
  const refresh=button('Atualizar publicação',async()=>{
    if(controller||epoch!==calendarState.permissionEpoch)return;
    const request=new AbortController();
    controller=request;
    section.setAttribute('aria-busy','true');
    try{
      const latest=unwrap(await api('/calendar-events/'+encodeURIComponent(event.id),'GET',undefined,request.signal),'event');
      if(!panel.open||request.signal.aborted||epoch!==calendarState.permissionEpoch)return;
      if(latest.version!==event.version){
        info(status,'O compromisso mudou. Reabra para conferir a revisão atual.',true);
        return;
      }
      const state=latest.publication?.state;
      info(status,Object.hasOwn(publicationLabels,state)?publicationLabels[state]:'A publicação está indisponível.');
    }catch(error){
      if(!panel.open||request.signal.aborted||epoch!==calendarState.permissionEpoch)return;
      if([401,403,404].includes(error.status))panel.close();
      else info(status,'Não foi possível atualizar a publicação. Tente novamente.',true);
    }finally{
      controller=undefined;
      section.removeAttribute('aria-busy');
    }
  },'ops-secondary');
  panel.addEventListener('close',()=>controller?.abort(),{once:true});
  section.append(el('h3','Publicação de agenda'),status,refresh);
  body.append(section);
}

async function eventDetails(event){
  if(event.archived||event.version!==undefined){
    const epoch=calendarState.permissionEpoch;
    try{
      const raw=await api('/calendar-events/'+encodeURIComponent(event.id));
      if(epoch!==calendarState.permissionEpoch)return;
      event=unwrap(raw,'event');
    }catch(error){
      if(epoch===calendarState.permissionEpoch){
        const feedback=modal('Compromisso indisponível.',error.message,'ops-meeting-dialog');
        if(error.status===401||error.status===403||error.status===404)void loadCalendar(true);
        feedback.showModal();
      }
      return;
    }
  }
  const panel=modal(event.title,meetingDateTime(event.start,event.timezone)+' → '+meetingDateTime(event.end,event.timezone),'ops-meeting-dialog');const body=el('div',undefined,'ops-dialog-body'),meta=el('div',undefined,'ops-event-detail-meta');meta.append(badge(syncLabels[event.syncStatus]||'Agenda do CRM',event.syncStatus==='uncertain'?'amber':'blue'),el('span','Fuso do compromisso: '+(event.timezone||'Não informado')));body.append(meta);appendPublicationStatus(body,panel,event);if(event.leadId)body.append(linkLead(event.leadId));if(event.description)body.append(el('p',event.description,'ops-event-description'));if(event.location)body.append(field('Local',el('span',event.location)));if(event.attendees?.length){const people=el('div',undefined,'ops-attendees');people.append(el('h3','Participantes'));for(const person of event.attendees)people.append(badge(person.name?person.name+' · '+person.email:person.email));body.append(people);}const controls=el('div',undefined,'ops-event-controls');if(safeMeetingUrl(event.meetingUrl)&&event.status!=='cancelled'){controls.append(action('Entrar na reunião','video',()=>joinMeeting(event),'ops-primary'));if(!context.calendarArchive&&can('meetings.transcribe'))controls.append(action('Entrar e transcrever','file',()=>captureMeeting(event),'ops-secondary'));}if(!event.archived&&canWriteCalendar()&&(event.version===undefined||event.writable)){const cancelKey=crypto.randomUUID();controls.append(button('Editar encontro',()=>{panel.close();void eventEditor(event);},'ops-secondary'));if(event.status!=='cancelled')controls.append(button('Cancelar reunião',async()=>{if(!confirm('Cancelar este compromisso? A integração, quando configurada, também receberá o cancelamento.'))return;try{const value=unwrap(await api('/calendar-events/'+encodeURIComponent(event.id),'PATCH',{status:'cancelled',...(event.version===undefined?{}:{version:event.version})},undefined,event.version===undefined?{}:{'Idempotency-Key':cancelKey}),'event');panel.close();await loadCalendar(true);await refreshLeadActivities();if(value.syncStatus==='uncertain')notify('calendar','O cancelamento precisa ser conferido na agenda externa.',true);}catch(error){body.prepend(notice(error.message));}},'ops-danger'));}body.append(controls);if(can('tasks.create')){const future=Date.parse(event.start)>Date.now(),due=future?new Date(Math.max(Date.now()+15*60000,Date.parse(event.start)-30*60000)):new Date(Date.now()+86400000);const suggestion=el('div',undefined,'ops-meeting-task-suggestion');suggestion.append(glyph('sparkles'),el('div'));suggestion.lastChild.append(el('strong',future?'Prepare a próxima conversa.':'Dê continuidade ao que foi conversado.'),el('p',future?'Reserve uma tarefa para revisar a pauta e o contexto do lead.':'Crie um follow-up com as decisões e os próximos passos da reunião.'));suggestion.append(button('Criar tarefa',()=>taskEditor(undefined,{title:(future?'Preparar reunião: ':'Follow-up da reunião: ')+event.title,description:future?'Revisar a pauta e o contexto para a reunião de '+dateTime(event.start):'Registrar e acompanhar os próximos passos combinados no encontro.',leadId:event.leadId||null,dueAt:due.toISOString(),suggestionKey:'meeting:'+event.id+':'+(future?'prepare':'followup')}),'ops-secondary'));body.append(suggestion);}
  if(context.calendarArchive&&(can('calendar.view')||can('calendar.view_team'))) controls.append(eventCalendarDownload(event,panel,body));
  if(context.calendarArchive&&(!event.archived||!context.meetingArchive)){panel.append(body);panel.showModal();return;}
  if(!event.archived&&can('meetings.transcribe'))body.append(notice('Para capturar uma reunião pelo navegador, autorize o áudio da aba da chamada e o microfone. O CRM transcreve o áudio autorizado e salva o resultado neste encontro e no lead.','video'));const history=el('section',undefined,'ops-transcript-section');history.dataset.archivedMeeting=String(event.archived===true);history.append(el('h3','Transcrições e histórico'));body.append(history);if(!event.archived&&can('meetings.transcribe'))body.append(audioUpload(event,history));panel.append(body);const view={eventId:event.id,target:history};transcriptViews.add(view);panel.addEventListener('close',()=>transcriptViews.delete(view),{once:true});panel.showModal();await renderTranscripts(history,{eventId:event.id});}
function calendarDownloadButton({label,path,filename,panel,feedback}){
  const viewer=window.crmAccess?.user?.()||me;
  const epoch=calendarState.permissionEpoch;
  const control=action(label,'download',async()=>{
    const controller=new AbortController();
    const close=()=>controller.abort();
    panel.addEventListener('close',close,{once:true});
    setBusy(control,true);
    info(feedback);
    try{
      if(!viewer?.id||!viewer.workspaceId)throw new Error('Entre novamente para baixar o compromisso.');
      const response=await fetch(path,{
        cache:'no-store',credentials:'same-origin',signal:controller.signal,
        headers:{'X-User-Id':viewer.id,'X-Workspace-Id':viewer.workspaceId}
      });
      if(!response.ok){
        const data=await response.json().catch(()=>({}));
        throw new Error(data.error||'Não foi possível baixar o compromisso.');
      }
      if(!response.headers.get('Content-Type')?.startsWith('text/calendar;'))throw new Error('O download retornou um arquivo inválido.');
      const blob=await response.blob();
      if(controller.signal.aborted||!panel.open||calendarState.permissionEpoch!==epoch)return;
      const url=URL.createObjectURL(blob),link=el('a');
      link.href=url;
      link.download=filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(error){
      if(!controller.signal.aborted&&panel.open)info(feedback,error.message,true);
    }finally{
      panel.removeEventListener('close',close);
      setBusy(control,false);
    }
  },'ops-secondary');
  return control;
}
function eventCalendarDownload(event,panel,body){
  const feedback=el('p',undefined,'ops-feedback');
  info(feedback);
  feedback.setAttribute('role','status');
  body.prepend(feedback);
  return calendarDownloadButton({label:'Baixar compromisso (.ics)',
    path:'/api/calendar-events/'+encodeURIComponent(event.id)+'/export',filename:'compromisso.ics',panel,feedback});
}
function joinMeeting(event){const url=safeMeetingUrl(event.meetingUrl);if(!url)return;window.open(url,'_blank','noopener,noreferrer');}
async function captureMeeting(event){if(!can('meetings.transcribe'))return;try{if(window.startMeetingCapture)await window.startMeetingCapture({event});else if(window.crmJoinMeeting)await window.crmJoinMeeting(event,{transcribe:true});else throw new Error('O recurso de captura não está disponível neste navegador. Use o envio de áudio ou o conector da reunião.');}catch(error){const panel=modal('Não foi possível iniciar a transcrição','Você pode tentar novamente ou enviar o áudio da reunião.');panel.append(notice(error.message));panel.showModal();}}
function audioUpload(event,history){const node=el('div',undefined,'ops-audio-upload'),file=input('file');file.accept='audio/*,video/webm';file.hidden=true;const status=el('p',undefined,'ops-feedback');status.hidden=true;const choose=action('Enviar áudio para transcrever','upload',()=>file.click(),'ops-secondary');file.onchange=async()=>{const selected=file.files[0];if(!selected)return;setBusy(choose,true);try{info(status,'Transcrevendo o áudio. Isso pode consumir créditos do provedor configurado.');await api('/meetings/'+encodeURIComponent(event.id)+'/transcribe','POST',{name:selected.name,mime:selected.type||'audio/webm',data:await fileData(selected),final:true});info(status,'Transcrição recebida e vinculada ao encontro.');await renderTranscripts(history,{eventId:event.id});await refreshLeadActivities();}catch(error){info(status,error.message,true);}finally{setBusy(choose,false);file.value='';}};node.append(choose,file,el('small','Áudio de até 8 MB. OpenAI ou Gemini precisa estar configurado para transcrever.'),status);return node;}
const archiveAccessChanged=error=>[401,403,404,409].includes(error.status);
async function loadArchivedTranscriptPage(details,row,cursors=[]){
  if(!details.open||row.pageRequest)return;
  const text=details.querySelector('.ops-transcript-text');
  if(!text)return;
  const request=new AbortController(),after=cursors.at(-1)??null;
  row.pageRequest=request;
  const epoch=calendarState.permissionEpoch;
  const navigation=details.querySelector('.ops-transcript-pages');
  for(const control of navigation?.children||[])control.disabled=true;
  text.setAttribute('aria-busy','true');
  try{
    const query=after===null?'':'?after='+String(after);
    const full=unwrap(await api('/transcripts/'+encodeURIComponent(row.id)+query,'GET',undefined,request.signal),'transcript');
    if(request.signal.aborted||epoch!==calendarState.permissionEpoch||!details.isConnected||!details.open)return;
    details.querySelector('.ops-transcript-page-error')?.remove();
    text.textContent=full.text||'A transcrição arquivada não tem trechos disponíveis.';
    details.querySelector('.ops-transcript-incomplete')?.remove();
    if(full.incomplete)details.append(el('p','A origem contém trechos sem posição confirmada. O texto preservado pode ter lacunas.',
      'ops-muted ops-transcript-incomplete'));
    navigation?.remove();
    const pages=el('div',undefined,'ops-transcript-pages');
    if(cursors.length)pages.append(button('Trechos anteriores',()=>loadArchivedTranscriptPage(details,row,cursors.slice(0,-1)),
      'ops-secondary'));
    if(Number.isInteger(full.nextAfter)&&(after===null||full.nextAfter>after)){
      pages.append(button('Próximos trechos',()=>loadArchivedTranscriptPage(details,row,[...cursors,full.nextAfter]),
        'ops-secondary'));
    }
    if(pages.childElementCount)details.append(pages);
  }catch(error){
    if(!request.signal.aborted&&epoch===calendarState.permissionEpoch&&details.isConnected&&details.open){
      details.querySelector('.ops-transcript-page-error')?.remove();
      if(archiveAccessChanged(error)){
        const dialog=details.closest('dialog');
        if(dialog)dialog.close();
        else{
          navigation?.remove();
          details.querySelector('.ops-transcript-incomplete')?.remove();
          text.textContent=error.message;
        }
      }else if(after===null)text.textContent=error.message;
      else details.append(el('p',error.message,'ops-error-copy ops-transcript-page-error'));
    }
  }finally{
    if(row.pageRequest===request){
      delete row.pageRequest;
      for(const control of navigation?.children||[])control.disabled=false;
      if(details.isConnected)text.removeAttribute('aria-busy');
    }
  }
}
function bindTranscriptDetails(details,row){
  details.transcriptRow=row;
  if(row.archived)details.dataset.archivedTranscript='true';
  details.addEventListener('toggle',()=>{
    if(!row.archived){void loadTranscriptText(details,row);return;}
    const text=details.querySelector('.ops-transcript-text');
    if(!details.open){
      row.pageRequest?.abort();
      delete row.pageRequest;
      if(text){
        text.textContent='Abra para consultar o texto.';
        text.removeAttribute('aria-busy');
      }
      for(const node of details.querySelectorAll('.ops-transcript-pages,.ops-transcript-incomplete,.ops-transcript-page-error'))node.remove();
      return;
    }
    for(const other of details.parentElement?.querySelectorAll('[data-archived-transcript][open]')||[]){
      if(other!==details)other.open=false;
    }
    void loadArchivedTranscriptPage(details,row);
  });
}
async function loadTranscriptText(details,row,force=false){
  if(row.archived)return;
  if(!details.open||row.loading||(!force&&row.loaded&&!row.truncated)||(!force&&row.text&&!row.truncated))return;
  const text=details.querySelector('.ops-transcript-text');if(!text)return;row.loading=true;text.setAttribute('aria-busy','true');
  try{const full=unwrap(await api('/transcripts/'+encodeURIComponent(row.id)),'transcript');if(!details.isConnected)return;row.text=full.text||full.chunks?.map(chunk=>chunk.text).join('\n')||'';row.truncated=false;row.loaded=true;text.textContent=row.text||'Ainda não há texto recebido.';}
  catch(error){if(details.isConnected)text.textContent=error.message;}
  finally{row.loading=false;if(details.isConnected)text.removeAttribute('aria-busy');}
}
function refreshExpandedTranscripts(target){for(const details of target.querySelectorAll('details[open][data-transcript-id]'))if(details.transcriptRow)void loadTranscriptText(details,details.transcriptRow,true);}
async function renderTranscripts(target,query,signal,force=false){
  const title=target.querySelector('h3'),revision=Number(target.dataset.request||0)+1;target.dataset.request=String(revision);
  if(!target.dataset.signature){target.replaceChildren();if(title)target.append(title);target.append(el('p','Consultando as transcrições…','ops-muted'));}
  try{const raw=await api('/transcripts?'+new URLSearchParams(query),'GET',undefined,signal);if(signal?.aborted||!target.isConnected||Number(target.dataset.request)!==revision)return;const rows=array(raw,'transcripts'),signature=JSON.stringify(rows);if(target.dataset.signature===signature){if(force)refreshExpandedTranscripts(target);return;}const expanded=new Set([...target.querySelectorAll('details[open][data-transcript-id]')].map(node=>node.dataset.transcriptId));target.dataset.signature=signature;target.replaceChildren();if(title)target.append(title);
    if(!rows.length){target.append(el('p',raw.archiveOnly?'Nenhuma transcrição arquivada vinculada.':'Ainda não há uma transcrição vinculada. Ao receber áudio ou o retorno do conector, o histórico aparecerá aqui.','ops-muted'));return;}
    for(const row of rows){const details=el('details',undefined,'ops-transcript-card');details.dataset.transcriptId=row.id;details.open=expanded.has(row.id);const summary=el('summary');summary.append(glyph('file'),el('strong',row.title||'Transcrição da reunião'),badge(row.status==='complete'?'Concluída':row.status==='recording'?'Em andamento':'Revisar',row.status==='complete'?'green':row.status==='failed'?'red':'blue'));details.append(summary,el('small',dateTime(row.completedAt||row.createdAt)+(row.provider?' · '+row.provider:''),'ops-transcript-meta'));const text=el('div',row.text||(row.archived?'Abra para consultar o texto.':'A transcrição ainda está sendo processada.'),'ops-transcript-text');details.append(text);bindTranscriptDetails(details,row);target.append(details);}
  }catch(error){
    if(error.name==='AbortError'||!target.isConnected||Number(target.dataset.request)!==revision)return;
    if(target.dataset.archivedMeeting==='true'&&archiveAccessChanged(error)){
      target.closest('dialog')?.close();
      return;
    }
    if(!target.dataset.signature){
      target.replaceChildren();
      if(title)target.append(title);
    }
    target.append(notice(error.message));
  }
}

function calendarImportControl(calendar,panel,feedback){
  const picker=input('file');
  picker.accept='.ics,text/calendar';
  picker.hidden=true;
  picker.setAttribute('aria-label','Arquivo iCalendar para '+calendar.name);
  const choose=action('Importar .ics','upload',()=>picker.click(),'ops-secondary');
  choose.setAttribute('aria-label','Importar .ics em '+calendar.name);
  const controls=el('div',undefined,'ops-account-actions');
  controls.append(choose,picker);
  const epoch=calendarState.permissionEpoch;
  picker.onchange=async()=>{
    const file=picker.files[0];
    picker.value='';
    if(!file)return;
    const controller=new AbortController();
    const close=()=>controller.abort();
    panel.addEventListener('close',close,{once:true});
    setBusy(choose,true);
    info(feedback);
    try{
      if(file.size>1024*1024)throw new Error('Use um arquivo iCalendar de até 1 MB.');
      const bytes=await file.arrayBuffer();
      let content;
      try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
      catch{throw new Error('Escolha um arquivo iCalendar UTF-8 válido.');}
      if(!panel.open||controller.signal.aborted||calendarState.permissionEpoch!==epoch)return;
      const result=await api('/calendars/'+encodeURIComponent(calendar.id)+'/import','POST',{content},controller.signal);
      if(!panel.open||controller.signal.aborted||calendarState.permissionEpoch!==epoch)return;
      info(feedback,result.imported+' alterações gravadas. '+result.unchanged+' compromissos já atualizados.');
      if(result.imported)void loadCalendar(true);
    }catch(error){
      if(!controller.signal.aborted&&panel.open)info(feedback,error instanceof TypeError?'Não foi possível conectar para importar o arquivo.':error.message,true);
    }finally{
      panel.removeEventListener('close',close);
      setBusy(choose,false);
    }
  };
  return controls;
}
async function openArchivedCalendars(){
  const panel=modal('Minhas agendas','Consulte agendas próprias e compartilhadas.');
  const body=el('div','Carregando agendas…','ops-dialog-body');
  const feedback=el('p',undefined,'ops-feedback');
  info(feedback);
  feedback.setAttribute('role','status');
  const range=calendarRange();
  const period=el('p','Período da agenda: '+dateOnly(range.from)+' até '+dateOnly(Date.parse(range.to)-1),'ops-muted');
  const downloads=el('div',undefined,'ops-dialog-body');
  downloads.append(period,feedback);
  panel.append(downloads,body);
  panel.showModal();
  let revision=0,signature;
  async function refresh(){
    const request=++revision;
    try{
      const {calendars}=await api('/calendars');
      if(!panel.open||revision!==request)return;
      const current=JSON.stringify(calendars);
      if(signature===current)return;
      signature=current;
      body.replaceChildren();
      if(!calendars.length)body.append(el('p','Nenhuma agenda disponível.','ops-muted'));
      for(const calendar of calendars){
        const card=el('article',undefined,'ops-calendar-account'),color=el('span',undefined,'ops-calendar-color');
        color.style.backgroundColor=calendar.color;
        const copy=el('div');
        copy.append(el('strong',calendar.name),el('p',calendar.timezone));
        if(calendar.archived)copy.append(el('small','Importada · consulta'));
        if(!calendar.active)copy.append(el('small','Inativa'));
        card.append(color,copy);
        if(can('calendar.view')||can('calendar.view_team')){
          const download=calendarDownloadButton({label:'Baixar período (.ics)',
            path:'/api/calendars/'+encodeURIComponent(calendar.id)+'/export?'+new URLSearchParams(range),
            filename:'agenda.ics',panel,feedback});
          download.setAttribute('aria-label','Baixar período de '+calendar.name+' (.ics)');
          card.append(download);
        }
        if(canWriteAgenda()&&calendar.writable){
          card.append(button('Configurar',()=>{panel.close();void calendarEditor(calendar);},'ops-secondary'));
          if(calendar.active&&!calendar.archived)card.append(calendarImportControl(calendar,panel,feedback));
        }
        body.append(card);
      }
      if(canWriteAgenda())body.append(action('Adicionar agenda','calendar',()=>{panel.close();void calendarEditor();},'ops-primary'));
    }catch(error){
      if(!panel.open||revision!==request)return;
      signature=undefined;
      body.replaceChildren(notice(error.message));
    }
  }
  document.addEventListener('crm:data-updated',refresh);
  panel.addEventListener('close',()=>document.removeEventListener('crm:data-updated',refresh),{once:true});
  await refresh();
}
async function calendarConnections(){await session();await loadContext();if(context.calendarArchive){await openArchivedCalendars();return;}const panel=modal('Uma agenda para cada operação.','Organize seus calendários e conecte as ferramentas usadas pela equipe.','ops-calendars-dialog');const body=el('div',undefined,'ops-dialog-body'),importStatus=el('div',undefined,'ops-feedback');importStatus.id='ops-calendar-import-status';importStatus.hidden=true;importStatus.setAttribute('role','status');importStatus.setAttribute('aria-live','polite');body.append(importStatus,el('p','Carregando agendas…','ops-muted'));panel.append(body);panel.showModal();function importResult(result,calendar){const imported=Math.max(0,Number(result?.imported)||0),skipped=Math.max(0,Number(result?.skipped)||0),reasons=[...new Set((Array.isArray(result?.errors)?result.errors:[]).map(reason=>String(reason?.message||reason)))];importStatus.replaceChildren(el('strong',calendar.name+': '+imported+' compromisso'+(imported===1?' importado':'s importados')+' · '+skipped+' ignorado'+(skipped===1?'':'s')+'.'));for(const reason of reasons.slice(0,4))importStatus.append(el('p',reason,'ops-error-copy'));if(reasons.some(reason=>/recorr/i.test(reason)))importStatus.append(el('p','Eventos recorrentes não são importados por arquivo. Use um conector com ocorrências expandidas.'));importStatus.dataset.error=String(skipped>0);importStatus.hidden=false;}async function load(){try{calendarState.calendars=array(await api('/calendars'),'calendars');if(!panel.open)return;body.replaceChildren(importStatus);if(!calendarState.calendars.length)body.append(empty('Comece com a agenda do CRM.','Você também pode conectar uma API ou importar compromissos em iCalendar.'));for(const calendar of calendarState.calendars){const card=el('article',undefined,'ops-calendar-account');const symbol=el('span',undefined,'ops-calendar-color');symbol.style.backgroundColor=calendar.color||'#2463f4';const copy=el('div');copy.append(el('strong',calendar.name),el('p',(calendar.native||['google','microsoft'].includes(calendar.provider)?calendar.provider==='google'?'Google Agenda':'Outlook / Microsoft':calendar.provider==='connector'?'API / conector':'Agenda do CRM')+' · '+(calendar.timezone||'America/Sao_Paulo')));if(calendar.lastSyncAt)copy.append(el('small','Última sincronização: '+dateTime(calendar.lastSyncAt)));if(calendar.lastError)copy.append(el('p',calendar.lastError,'ops-error-copy'));const controls=el('div',undefined,'ops-account-actions');if(can('calendar.manage')){controls.append(button('Configurar',()=>{panel.close();void calendarEditor(calendar);},'ops-secondary'));if(calendar.provider==='connector'||calendar.native||['google','microsoft'].includes(calendar.provider))controls.append(button('Sincronizar',async event=>{setBusy(event.currentTarget,true);try{await api('/calendars/'+encodeURIComponent(calendar.id)+'/sync','POST',{});await load();if(panels.has('calendar'))await loadCalendar(true);}catch(error){copy.append(el('p',error.message,'ops-error-copy'));}finally{setBusy(event.currentTarget,false);}},'ops-secondary'));const importInput=input('file');importInput.accept='.ics,text/calendar';importInput.hidden=true;importInput.onchange=async()=>{const file=importInput.files[0];if(!file)return;try{if(file.size>2*1024*1024)throw new Error('Use um arquivo iCalendar de até 2 MB.');const result=await api('/calendars/'+encodeURIComponent(calendar.id)+'/import','POST',{content:await file.text()});importResult(result,calendar);await load();if(panels.has('calendar'))await loadCalendar(true);}catch(error){importStatus.replaceChildren(el('strong','Não foi possível importar o arquivo.'),el('p',error.message,'ops-error-copy'));importStatus.dataset.error='true';importStatus.hidden=false;}finally{importInput.value='';}};controls.append(button('Importar .ics',()=>importInput.click(),'ops-quiet'),importInput);}const exportLink=el('a','Exportar .ics','ops-link');exportLink.href='/api/calendars/'+encodeURIComponent(calendar.id)+'/export';exportLink.download='agenda.ics';controls.append(exportLink);card.append(symbol,copy,controls);body.append(card);}if(can('calendar.manage')){if(can('integrations.manage')&&window.openIntegrationConnectCenter)body.append(action('Conectar Google ou Microsoft','plug',()=>{panel.close();void window.openIntegrationConnectCenter({service:'calendar'});},'ops-primary'));body.append(action('Adicionar agenda','calendar',()=>{panel.close();void calendarEditor();},'ops-secondary'));}body.append(notice('Google e Microsoft podem ser conectados autorizando sua conta. Outros calendários continuam disponíveis por API ou iCalendar; um conector próprio precisa manter a autorização do provedor.','plug'));if(can('integrations.manage'))body.append(button('Receber transcrições automaticamente',meetingSettings,'ops-secondary'));}catch(error){body.replaceChildren(importStatus,notice(error.message));}}await load();}
async function calendarEditor(calendar,onCreated){
  const permissionEpoch=calendarState.permissionEpoch;
  await session();
  await loadContext();
  if(permissionEpoch!==calendarState.permissionEpoch||!canWriteAgenda()||calendar?.archived)return;
  const localOnly=context.calendarArchive&&context.calendarWrite;
  if(localOnly&&calendar){
    try{
      const opened=unwrap(await api('/calendars/'+encodeURIComponent(calendar.id)),'calendar');
      if(permissionEpoch!==calendarState.permissionEpoch||!canWriteAgenda())return;
      if(!opened.writable||opened.archived)throw new Error('Agenda indisponível para edição.');
      calendar=opened;
    }catch(error){
      if(permissionEpoch===calendarState.permissionEpoch)notify('calendar',error.message,true);
      return;
    }
  }
  const native=Boolean(calendar?.native||['google','microsoft'].includes(calendar?.provider));
  const panel=modal(calendar?'Configure sua agenda.':'Escolha como organizar seus encontros.',native?'A autorização do provedor é preservada. Ajuste os dados e a visibilidade desta agenda.':localOnly?'Ajuste o nome, o fuso e a visibilidade da agenda local.':'Crie uma agenda do CRM ou conecte Google e Microsoft autorizando sua conta.','ops-calendar-editor');panel.dataset.permission='calendar.manage';
  if(!localOnly&&!calendar&&can('integrations.manage')&&window.openIntegrationConnectCenter){const quick=el('div',undefined,'ops-dialog-body');quick.append(notice('Para uma agenda externa, escolha o provedor. Você autoriza a conta e seleciona a agenda, sem configurar endpoints.','calendar'));const controls=el('div',undefined,'ops-header-actions');for(const [id,label]of [['google','Google Agenda'],['microsoft','Outlook / Microsoft']])controls.append(action('Conectar '+label,'plug',()=>{panel.close();void window.openIntegrationConnectCenter({provider:id,service:'calendar'});},'ops-secondary'));quick.append(controls);panel.append(quick);}
  const form=el('form',undefined,'ops-form');form.id='ops-calendar-form';const name=input('text',calendar?.name||'','Ex.: Comercial B2B');name.required=true;name.maxLength=80;name.id='calendar-name';const color=input('color',calendar?.color||'#2463f4');color.id='calendar-color';const timezone=input('text',calendar?.timezone||'America/Sao_Paulo');timezone.id='calendar-timezone';timezone.required=true;
  const provider=select([['local','Agenda do CRM'],['connector','API ou conector externo'],...(native?[[calendar.provider,calendar.provider==='google'?'Google Agenda · autorização conectada':'Outlook · autorização conectada']]:[])],calendar?.provider||'local');provider.id='calendar-provider';if(native)provider.disabled=true;
  const shared=input('checkbox');shared.checked=Boolean(calendar?.shared);const sharedLabel=el('label',undefined,'ops-inline-check');sharedLabel.append(shared,el('span','Disponibilizar esta agenda à equipe autorizada'));const grid=el('div',undefined,'ops-form-grid');grid.append(field('Nome da agenda *',name),field('Fuso horário *',timezone),field('Cor no calendário',color));if(!localOnly)grid.append(field('Tipo de conexão',provider));
  const syncEnabled=input('checkbox');syncEnabled.id='calendar-sync-enabled';syncEnabled.checked=calendar?.syncEnabled!==false;const syncLabel=el('label',undefined,'ops-inline-check');syncLabel.append(syncEnabled,el('span','Sincronizar automaticamente quando a conexão estiver configurada'));form.append(grid,sharedLabel);const active=input('checkbox');active.checked=calendar?.active!==false;if(localOnly){const label=el('label',undefined,'ops-inline-check');label.append(active,el('span','Agenda ativa'));form.append(label);}else form.append(syncLabel);
  if(native){form.append(notice('Esta agenda usa a autorização '+(calendar.provider==='google'?'Google':'Microsoft')+(calendar.email?' de '+calendar.email:'')+'. Não é necessário informar token, servidor ou endpoint.'+(calendar.writable===false?' O provedor liberou somente leitura.':''),'shield'));if(can('integrations.manage')&&calendar.ownerUserId===me?.id&&window.openIntegrationConnectCenter)form.append(button('Gerenciar autorização',()=>{panel.close();void window.openIntegrationConnectCenter({accountId:calendar.oauthAccountId,service:'calendar'});},'ops-quiet'));}
  const connection=el('fieldset',undefined,'ops-connector-fields');connection.append(el('legend','Conexão avançada com a agenda'));const fields={};for(const [key,label,help]of [['listUrl','Consultar compromissos','Retorno esperado: {"events":[…]}.'],['createUrl','Criar compromisso','Retorno esperado: {"success":true,"event":{"id":"…"}}.'],['updateUrl','Atualizar compromisso','Informe o endpoint que atualiza o evento pelo identificador externo.'],['cancelUrl','Cancelar compromisso','Informe o endpoint de cancelamento.']]){const control=input('url',calendar?.connector?.[key]||'','https://seu-conector.com/agenda/…');control.dataset.connectorUrl=key;control.pattern='https://.*';fields[key]=control;connection.append(field(label,control,help));}
  const token=input('password','','Token de acesso ou credencial do conector');token.id='calendar-connector-token';token.autocomplete='new-password';connection.append(field('Token Bearer',token,calendar?.connector?.headers?.Authorization?'Credencial protegida. Deixe em branco para manter.':'Opcional. Enviado em Authorization: Bearer ….'),notice('Use um conector que mantenha o OAuth do provedor, valide conflitos e devolva o resultado real. Solicitações sem confirmação ficam pendentes de revisão.','shield'));form.append(connection);
  const update=()=>{connection.hidden=native||provider.value!=='connector';if(provider.value==='connector'&&!can('integrations.manage')){provider.value=calendar?.provider||'local';connection.hidden=provider.value!=='connector';}};provider.onchange=update;if(native||!can('integrations.manage')){provider.disabled=true;for(const control of connection.querySelectorAll('input'))control.disabled=true;if(calendar?.provider==='connector')connection.prepend(notice('Os destinos e as credenciais desta integração estão protegidos para o seu perfil. Alterar o nome ou a cor preserva a conexão existente.','shield'));}update();panel.append(form);
  const {save,status}=footer(panel,form,calendar?'Salvar agenda':'Criar agenda');let attempt;form.onsubmit=async event=>{event.preventDefault();if(!form.reportValidity())return;try{new Intl.DateTimeFormat('pt-BR',{timeZone:timezone.value.trim()});}catch{return info(status,'Informe um fuso horário válido.',true);}const payload={name:name.value.trim(),color:color.value,timezone:timezone.value.trim(),provider:native?calendar.provider:provider.value,shared:shared.checked,syncEnabled:localOnly?false:syncEnabled.checked};if(localOnly){payload.active=active.checked;if(calendar)payload.version=calendar.version;}if(provider.value==='connector'&&can('integrations.manage')&&!native){payload.connector=Object.fromEntries(Object.entries(fields).map(([key,control])=>[key,control.value.trim()]));if(token.value)payload.connector.headers={Authorization:'Bearer '+token.value};if(!fields.listUrl.value&&!fields.createUrl.value)return info(status,'Informe pelo menos um endpoint de consulta ou criação.',true);}const signature=JSON.stringify(payload);if(!attempt||attempt.signature!==signature)attempt={signature,key:crypto.randomUUID()};setBusy(save,true);try{await api('/calendars'+(calendar?'/'+encodeURIComponent(calendar.id):''),calendar?'PATCH':'POST',payload,undefined,localOnly?{'Idempotency-Key':attempt.key}:{});token.value='';panel.close();if(panels.has('calendar'))await loadCalendar(true);if(onCreated)onCreated();}catch(error){info(status,error.message,true);}finally{setBusy(save,false);}};panel.showModal();name.focus();
}

async function meetingSettings(){const panel=modal('O histórico chega até o lead.','Receba eventos e transcrições da ferramenta que grava suas reuniões.');const body=el('div',undefined,'ops-dialog-body');body.append(el('p','Carregando integração…','ops-muted'));panel.append(body);panel.showModal();try{const value=await api('/meeting-settings');if(!panel.open)return;body.replaceChildren();const url=input('text',value.incomingUrl||'');url.readOnly=true;url.setAttribute('aria-label','URL para receber eventos de reuniões');body.append(field('URL de recebimento',url),notice(value.localOnly?'A URL é local. Configure um domínio público HTTPS do CRM para receber eventos do provedor.':'Configure o conector para enviar o identificador da reunião e o texto da transcrição a este endereço. Mantenha a URL privada.','plug'));const code=el('pre',JSON.stringify(value.example||{eventId:'evento-unico',meetingId:'id-da-reuniao-no-crm',type:'transcript',text:'Texto da reunião recebido pelo conector.'},null,2),'ops-code');body.append(el('h3','Exemplo de evento'),code,notice(value.transcription?.configured?'Há um provedor de transcrição disponível na instalação.':'Para transcrever o áudio capturado no navegador, configure OpenAI ou Gemini nas conexões de IA.','file'));}catch(error){body.replaceChildren(notice(error.message));}}

// Campaign/company intelligence.
export async function openCompanyCenter(){await session();const panel=createPanel('company','Inteligência da empresa');panel.actions.replaceChildren();openSection('company','Inteligência da empresa');if(companyState.dirty)renderCompany();else await loadCompany();}
export function closeCompanyCenter(){const form=document.getElementById('company-intelligence-form');if(form&&companyState.dirty)readCompanyForm(form);closeSection('company');}
async function loadCompany(){
  const panel=panels.get('company');
  if(!panel||!can('company.view'))return;
  const epoch=++companyState.epoch;
  panel.content.setAttribute('aria-busy','true');
  notify('company');
  try{
    const snapshot=await api('/company-profile');
    if(epoch!==companyState.epoch)return;
    companyState.archiveOnly=snapshot.archiveOnly===true;
    companyState.storage=snapshot.storage??null;
    companyState.profileWritable=snapshot.profileWritable===true;
    companyState.filesWritable=snapshot.filesWritable===true;
    companyState.profile=unwrap(snapshot,'profile')||{};
    companyState.confirmedProfile={...companyState.profile};
    if(!companyState.profile.name)companyState.profile.name=me?.workspace?.name||'';
    companyState.files=array(snapshot,'files');
    companyState.dirty=false;companyState.editing=false;
    renderCompany();
  }catch(error){
    if(epoch!==companyState.epoch)return;
    companyState.profile={};
    companyState.files=[];
    companyState.dirty=false;
    notify('company',error.message,true);
    panel.content.replaceChildren(empty('Inteligência da empresa indisponível.','Atualize a consulta para tentar novamente.',
      button('Tentar novamente',()=>loadCompany(),'ops-secondary')));
  }finally{if(epoch===companyState.epoch)panel.content.removeAttribute('aria-busy');}
}
const companyFields={business:[['name','Nome da empresa','Ex.: Bluevec Hub'],['website','Site','https://suaempresa.com.br'],['description','O que sua empresa faz?','Conte a história, o posicionamento e o problema que sua empresa resolve.']],offer:[['services','Produtos e serviços','Descreva as ofertas, entregas e diferenciais de cada serviço.'],['billingModels','Formas de faturamento e cobrança','Ex.: recorrência mensal, projeto fechado, implantação + mensalidade, condições comerciais.'],['differentiators','Diferenciais e provas','Resultados, cases, credenciais e motivos para escolher sua empresa.']],prospecting:[['prospectingGoals','Objetivos de prospecção','Ex.: gerar diagnósticos B2B, captar oportunidades B2C ou reativar clientes.'],['idealCustomer','Quem é o cliente ideal?','Segmentos, porte, região, cargos, momento de compra e sinais de interesse.'],['objections','Objeções e respostas','Dúvidas frequentes, resistências e como sua equipe costuma responder.']],brand:[['tone','Tom de voz','Como a empresa quer conversar: próxima, técnica, objetiva, consultiva…'],['guidelines','Regras e limites','O que deve ser respeitado, o que não prometer e quais informações precisam de confirmação.']]};
const nativeCompany=()=>companyState.storage==='postgres'||companyState.archiveOnly;
const canWriteCompany=(section='profile')=>can('company.manage')&&(!nativeCompany()||companyState[section+'Writable']);
function renderCompany(){
  const {content}=panels.get('company');
  const profile=companyState.profile,editable=canWriteCompany(),editing=editable&&companyState.editing;
  const form=el('form',undefined,'ops-company-form');form.id='company-intelligence-form';
  const layout=el('div',undefined,'ops-company-layout'),rail=el('aside',undefined,'ops-company-rail');
  const brand=el('div',undefined,'ops-company-brand'),logo=el('div',undefined,'ops-company-logo');
  if(profile.logoId){
    const image=el('img');image.src='/api/company-files/'+encodeURIComponent(profile.logoId)+'/download?inline=1';
    image.alt='Logo da empresa';logo.append(image);
  }else logo.append(glyph('building'));
  brand.append(logo,el('strong',profile.name||me?.workspace?.name||'Sua empresa'));rail.append(brand);
  const sections=[['business','Empresa','building'],['offer','Oferta e receita','bookmark'],['prospecting','Prospecção','trend'],['brand','Marca e materiais','file']];
  const tabs=el('div',undefined,'ops-company-tabs');tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','Inteligência da empresa');
  function switchTab(key){
    readCompanyForm(form);companyState.tab=key;renderCompany();document.getElementById('company-tab-'+key)?.focus({preventScroll:true});
  }
  for(const [index,[key,label,name]] of sections.entries()){
    const tab=action(label,name,()=>switchTab(key),'ops-company-tab');
    tab.setAttribute('role','tab');tab.setAttribute('aria-selected',String(companyState.tab===key));
    tab.setAttribute('aria-controls','company-intelligence-panel');tab.tabIndex=companyState.tab===key?0:-1;
    tab.id='company-tab-'+key;
    tab.onkeydown=event=>{
      const to={ArrowLeft:(index+3)%4,ArrowRight:(index+1)%4,Home:0,End:3}[event.key];
      if(to===undefined)return;
      event.preventDefault();switchTab(sections[to][0]);
    };
    tabs.append(tab);
  }
  rail.append(tabs);
  const main=el('section',undefined,'ops-company-main');main.id='company-intelligence-panel';main.setAttribute('role','tabpanel');
  main.setAttribute('aria-labelledby','company-tab-'+companyState.tab);
  const head=el('div',undefined,'ops-company-section-header');
  const headings={business:'Dados da empresa',offer:'Produtos e condições comerciais',prospecting:'Público e abordagem',brand:'Comunicação e materiais'};
  head.append(el('h2',headings[companyState.tab]));
  if(editable&&!editing){
    const edit=button('Editar informações',()=>{
      companyState.editing=true;renderCompany();document.querySelector('[data-company-field]')?.focus();
    },'ops-secondary');
    edit.id='company-edit';head.append(edit);
  }
  main.append(head);
  const readFields=el('dl',undefined,'ops-company-properties');
  for(const [key,label,placeholder] of companyFields[companyState.tab]){
    if(!editing){
      const item=el('div');item.append(el('dt',label),el('dd',profile[key]||'Não informado'));readFields.append(item);continue;
    }
    const control=['name','website'].includes(key)?input(key==='website'?'url':'text',profile[key]||'',placeholder):textarea(profile[key],placeholder,4);
    control.id='company-'+key;control.dataset.companyField=key;
    if(key==='name'){control.required=true;control.maxLength=160;}
    if(key==='website')control.maxLength=1000;
    main.append(field(label+(key==='name'?' *':''),control));
  }
  if(!editing)main.append(readFields);
  if(companyState.tab==='brand')main.append(companyUploads());
  if(editing){
    const share=input('checkbox');share.id='company-share-with-agents';share.checked=Boolean(profile.shareWithAgents);
    const label=el('label',undefined,'ops-company-share'),description=el('div');
    description.append(el('strong','Disponibilizar esta inteligência aos agentes de IA'),el('small',profile.publicationPaused?'A preferência será salva. A publicação está em pausa neste ambiente.':'Os agentes desta empresa recebem o contexto aprovado como referência.'));
    label.append(share,description);main.append(label);
  }else{
    const sharing=profile.shareWithAgents?'Compartilhamento com agentes habilitado.':'Compartilhamento com agentes desabilitado.';
    main.append(el('p',sharing+(profile.publicationPaused?' Publicação em pausa neste ambiente.':''),'ops-muted'));
  }
  layout.append(rail,main);form.append(layout);
  const state=el('span',companyState.dirty?'Alterações ainda não salvas':'Informações salvas na conta de trabalho');state.id='company-save-state';
  const save=button('Salvar inteligência',undefined,'ops-primary');save.id='company-save';save.type='submit';
  if(editing){const footer=el('div',undefined,'ops-company-footer');footer.append(state,save);form.append(footer);}
  form.oninput=event=>{
    if(!editing||!event.target.matches('[data-company-field],#company-share-with-agents'))return;
    companyState.dirty=true;state.textContent='Alterações ainda não salvas';
  };form.onchange=form.oninput;
  form.onsubmit=async event=>{
    event.preventDefault();if(!editing||!canWriteCompany()||form.inert)return;readCompanyForm(form);
    const website=input('url',profile.website||'');
    const invalid=!profile.name?.trim()?'name':!website.validity.valid?'website':null;
    if(invalid){
      companyState.tab='business';renderCompany();
      const control=document.getElementById('company-'+invalid);control.focus();control.reportValidity();return;
    }
    if(!form.reportValidity())return;
    const epoch=companyState.epoch;
    const fields=Object.values(companyFields).flat().map(([key])=>[key,profile[key]]);
    const native=nativeCompany();
    const payload=native?{...Object.fromEntries(fields),shareWithAgents:profile.shareWithAgents,logoId:profile.logoId,version:profile.version}:profile;
    const signature=JSON.stringify(payload);
    if(companyState.attempt?.signature!==signature)companyState.attempt={signature,key:crypto.randomUUID()};
    setBusy(save,true);form.inert=true;
    try{
      const saved=unwrap(await api('/company-profile','PUT',payload,undefined,native?{'Idempotency-Key':companyState.attempt.key}:{}),'profile');
      if(epoch!==companyState.epoch)return;
      companyState.profile=saved;
      companyState.confirmedProfile={...saved};
      companyState.dirty=false;companyState.editing=false;
      companyState.attempt=undefined;
      renderCompany();
      document.getElementById('company-edit')?.focus({preventScroll:true});notify('company','Inteligência atualizada.');
    }catch(error){if(epoch===companyState.epoch)notify('company',error.message,true);}
    finally{form.inert=false;setBusy(save,false);}};content.replaceChildren();if(companyState.archiveOnly){content.append(notice(companyState.profile.needsReview?'Perfil arquivado com campos pendentes de revisão.':'Materiais arquivados disponíveis para consulta.','file'));}content.append(form);}
function readCompanyForm(form){for(const control of form.querySelectorAll('[data-company-field]'))companyState.profile[control.dataset.companyField]=control.value;const share=form.querySelector('#company-share-with-agents');if(share)companyState.profile.shareWithAgents=share.checked;}
function companyUploads(){const section=el('section',undefined,'ops-company-files');section.append(el('h3','Sua marca e os materiais de referência'));const logo=el('div',undefined,'ops-logo-upload');logo.append(el('strong','Logo da empresa'),el('p','PNG, JPEG ou WebP. O arquivo identifica a sua empresa nesta área.','ops-muted'));const logoInput=input('file');logoInput.accept='image/png,image/jpeg,image/webp';logoInput.hidden=true;const chooseLogo=action('Enviar logo','upload',()=>logoInput.click(),'ops-secondary');chooseLogo.hidden=!canWriteCompany('files');logoInput.onchange=()=>uploadCompanyFiles(logoInput.files,'logo');logo.append(chooseLogo,logoInput);const drop=el('div',undefined,'ops-file-drop');drop.tabIndex=canWriteCompany('files')?0:-1;drop.setAttribute('role','group');drop.setAttribute('aria-label','Adicionar materiais de inteligência');drop.hidden=!canWriteCompany('files');drop.append(glyph('upload'),el('strong','Arraste os materiais da empresa'),el('p','Apresentações em PDF, documentos, textos e imagens. Até 8 MB por arquivo.'));const fileInput=input('file');fileInput.multiple=true;fileInput.accept='.pdf,.docx,.txt,.md,.csv,.json,.html,.htm,.png,.jpg,.jpeg';fileInput.hidden=true;const choose=button('Escolher arquivos',()=>fileInput.click(),'ops-secondary');choose.hidden=!canWriteCompany('files');fileInput.onchange=()=>uploadCompanyFiles(fileInput.files,'document');drop.append(choose,fileInput);logo.hidden=!canWriteCompany('files');if(canWriteCompany('files')){drop.ondragover=event=>{event.preventDefault();drop.classList.add('is-dragover');};drop.ondragleave=()=>drop.classList.remove('is-dragover');drop.ondrop=event=>{event.preventDefault();drop.classList.remove('is-dragover');void uploadCompanyFiles(event.dataTransfer.files,'document');};drop.onpaste=event=>{const files=[...(event.clipboardData?.items||[])].filter(item=>item.kind==='file').map(item=>item.getAsFile()).filter(Boolean);if(files.length){event.preventDefault();void uploadCompanyFiles(files,'document');}};drop.onkeydown=event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();fileInput.click();}};}const list=el('div',undefined,'ops-company-file-list');if(!companyState.files.length)list.append(el('p','Nenhum material enviado ainda.','ops-muted'));for(const file of companyState.files){const row=el('article',undefined,'ops-company-file');row.append(glyph(file.kind==='logo'?'building':'file'),el('div'));const text=row.lastChild;text.append(el('strong',file.name),el('small',(file.kind==='logo'?'Logo · ':'')+size(file.size)+(file.characters?' · '+file.characters.toLocaleString('pt-BR')+' caracteres extraídos':'')));const download=el('a','Baixar','ops-link');download.href='/api/company-files/'+encodeURIComponent(file.id)+'/download';download.download=file.name;row.append(download);if(canWriteCompany('files')){const remove=action('','x',()=>removeCompanyFile(file),'ops-icon-button');remove.setAttribute('aria-label','Remover '+file.name);row.append(remove);}list.append(row);}section.append(logo,drop,list);return section;}
const materialRequests=new Map();
function preserveCompanyDraft(){
  const form=document.getElementById('company-intelligence-form');
  if(form?.isConnected)readCompanyForm(form);
}
function mergeCompanyProfile(profile){
  if(!profile)return true;
  if(!companyState.dirty){
    companyState.profile=profile;
    companyState.confirmedProfile={...profile};
    return true;
  }
  const editedFields=Object.values(companyFields).flat().map(([name])=>name).concat('shareWithAgents');
  if(editedFields.some(field=>companyState.confirmedProfile?.[field]!==profile[field]))return false;
  for(const field of ['logoId','version','updatedAt','publicationPaused'])companyState.profile[field]=profile[field];
  companyState.confirmedProfile={...profile};
  return true;
}
async function removeCompanyFile(file){
  if(!canWriteCompany('files')||!confirm('Retirar este material da inteligência da empresa?'))return;
  const native=nativeCompany(),epoch=companyState.epoch;
  const operation='remove:'+file.id;
  if(!materialRequests.has(operation))materialRequests.set(operation,crypto.randomUUID());
  try{
    const result=await api('/company-files/'+encodeURIComponent(file.id),'DELETE',undefined,undefined,
      native?{'Idempotency-Key':materialRequests.get(operation)}:{});
    if(epoch!==companyState.epoch)return;
    preserveCompanyDraft();
    companyState.files=companyState.files.filter(item=>item.id!==file.id);
    const merged=!native||mergeCompanyProfile(result.profile);
    if(!native&&companyState.profile.logoId===file.id)companyState.profile.logoId=null;
    materialRequests.delete(operation);
    renderCompany();
    if(!merged)notify('company','Material retirado. O perfil também mudou em outra sessão. Preserve suas alterações antes de atualizar.',true);
  }catch(error){if(epoch===companyState.epoch)notify('company',error.message,true);}
}
async function uploadCompanyFiles(fileList,kind){
  if(!canWriteCompany('files'))return;
  const files=Array.from(fileList||[]),epoch=companyState.epoch,native=nativeCompany();
  if(!files.length)return;
  preserveCompanyDraft();
  try{
    let merged=true;
    for(const file of files){
      if(kind==='document'&&!/\.(pdf|docx|txt|md|csv|json|html?|jpe?g|png)$/i.test(file.name)){
        throw new Error('Use PDF, DOCX, texto, HTML, JPEG ou PNG para os materiais.');
      }
      if(file.size>8*1024*1024)throw new Error('Envie arquivos de até 8 MB.');
      notify('company','Enviando '+file.name+'…');
      const payload={name:file.name,mime:file.type||'application/octet-stream',data:await fileData(file),kind};
      if(epoch!==companyState.epoch||!canWriteCompany('files'))return;
      if(native&&kind==='logo')payload.profileVersion=companyState.profile.version;
      const raw=await api('/company-files','POST',payload,undefined,native?{'Idempotency-Key':crypto.randomUUID()}:{});
      if(epoch!==companyState.epoch)return;
      preserveCompanyDraft();
      const saved=unwrap(raw,'file');
      companyState.files=companyState.files.filter(item=>item.id!==saved.id);
      companyState.files.push(saved);
      if(native)merged=mergeCompanyProfile(raw.profile)&&merged;
      else if(kind==='logo')companyState.profile.logoId=saved.id;
    }
    renderCompany();
    notify('company',merged?'Materiais enviados.':'Materiais enviados. O perfil também mudou em outra sessão. Preserve suas alterações antes de atualizar.',!merged);
  }catch(error){
    if(epoch!==companyState.epoch)return;
    preserveCompanyDraft();
    renderCompany();
    notify('company',error.message,true);
  }
}

// Related activities stay in the opened lead, without mixing company data.
function clearLeadActivities(){leadEpoch++;leadController?.abort();leadController=undefined;openedLead=undefined;document.getElementById('lead-operations-panel')?.remove();}
async function refreshLeadActivities(forceTranscripts=false){if(!openedLead)return;return loadLeadActivities(openedLead,forceTranscripts);}
async function loadLeadActivities(lead,forceTranscripts=false){
  const same=openedLead?.id===lead.id,epoch=++leadEpoch;leadController?.abort();leadController=new AbortController();const signal=leadController.signal;let panel=document.getElementById('lead-operations-panel');if(!panel){panel=el('section',undefined,'ops-lead-activities');panel.id='lead-operations-panel';(document.getElementById('lead-related')||document.getElementById('conversation')||document.body).append(panel);}if(!same)panel.replaceChildren();openedLead=lead;
  if(!can('tasks.view')&&!can('calendar.view')){panel.remove();return;}if(!panel.querySelector('.ops-lead-heading')){const heading=el('div',undefined,'ops-lead-heading');heading.append(glyph('calendar'),el('h3','Próximos passos e reuniões'));panel.append(heading);}let body=panel.querySelector('.ops-lead-activity-body');if(!body){body=el('div',undefined,'ops-lead-activity-body');panel.append(body);body.append(el('p','Consultando os próximos passos…','ops-muted'));}
  await loadContext();if(signal.aborted||epoch!==leadEpoch||!panel.isConnected)return;
  const requests=[];if(can('tasks.view'))requests.push(['tasks',api('/tasks?leadId='+lead.id,'GET',undefined,signal)]);if(can('tasks.create')&&!context.taskArchive)requests.push(['suggestions',api('/tasks/suggestions?leadId='+lead.id,'GET',undefined,signal)]);if(can('calendar.view')){requests.push(['events',api('/calendar-events?leadId='+lead.id,'GET',undefined,signal)]);if(!context.calendarArchive||context.meetingArchive)requests.push(['transcripts',api('/transcripts?leadId='+lead.id,'GET',undefined,signal)]);}const values=await Promise.allSettled(requests.map(([,request])=>request));if(signal.aborted||epoch!==leadEpoch||!panel.isConnected)return;const data={};let firstError,accessChanged=false;values.forEach((result,index)=>{if(result.status==='fulfilled'){const key=requests[index][0];data[key]=array(result.value,key);if(key==='tasks')data.tasksArchiveOnly=result.value.archiveOnly===true;}else if(result.reason.name!=='AbortError'){firstError??=result.reason.message;accessChanged||=archiveAccessChanged(result.reason);}});const signature=JSON.stringify([data,firstError]);if(same&&panel.dataset.signature===signature){if(forceTranscripts)refreshExpandedTranscripts(body);return;}const expanded=new Set([...body.querySelectorAll('details[open][data-transcript-id]')].map(node=>node.dataset.transcriptId));if(same&&!accessChanged&&body.contains(document.activeElement)&&document.activeElement.matches('input,textarea,select'))return;panel.dataset.signature=signature;body.replaceChildren();
  if(can('tasks.view')){const tasks=el('div',undefined,'ops-lead-tasks');tasks.append(el('h4','Tarefas deste lead'));for(const task of(data.tasks||[]).filter(value=>value.status!=='cancelled').sort((a,b)=>Number(a.status==='done')-Number(b.status==='done')||(a.status==='done'?Date.parse(b.dueAt)-Date.parse(a.dueAt):Date.parse(a.dueAt)-Date.parse(b.dueAt))).slice(0,5)){const row=el('div',undefined,'ops-lead-task');const done=input('checkbox');done.checked=task.status==='done';done.disabled=!canEditTask(task);done.setAttribute('aria-label',(done.checked?'Reabrir':'Concluir')+' '+task.title);done.onchange=async()=>{try{await updateTaskStatus(task,done.checked?'done':'open');await refreshLeadActivities();}catch(error){done.checked=!done.checked;row.append(el('small',error.message,'ops-error-copy'));}};const copy=el('div');copy.append(button(task.title,()=>taskEditor(task),'ops-link'),el('small',dateTime(task.dueAt)+' · '+(task.assigneeName||memberName(task.assigneeId))));row.append(done,copy);tasks.append(row);}if(!(data.tasks||[]).length)tasks.append(el('p','Nenhuma tarefa vinculada.','ops-muted'));if(can('tasks.create')&&!data.tasksArchiveOnly)tasks.append(button('+ Criar tarefa',()=>taskEditor(undefined,{leadId:lead.id,title:'Acompanhar '+lead.name}),'ops-quiet'));body.append(tasks);}
  if((data.suggestions||[]).length){const list=el('div',undefined,'ops-lead-suggestions');list.append(el('h4','Sugestões para continuar'));for(const suggestion of data.suggestions.slice(0,3)){const card=el('article');card.append(glyph('sparkles'),el('div'));card.lastChild.append(el('strong',suggestion.title),el('p',suggestion.reason||suggestion.description||'Próximo passo sugerido pelo contexto do lead.'));card.append(button('Criar tarefa',()=>taskEditor(undefined,{...suggestion,leadId:lead.id,suggestionKey:suggestion.key}),'ops-secondary'));list.append(card);}body.append(list);}
  if(can('calendar.view')){const events=el('div',undefined,'ops-lead-events');events.append(el('h4','Reuniões e compromissos'));for(const event of[...(data.events||[])].sort((a,b)=>{const futureA=a.status!=='cancelled'&&Date.parse(a.end)>=Date.now(),futureB=b.status!=='cancelled'&&Date.parse(b.end)>=Date.now();return Number(futureB)-Number(futureA)||(futureA?Date.parse(a.start)-Date.parse(b.start):Date.parse(b.start)-Date.parse(a.start));}).slice(0,4))events.append(eventMiniCard(event));if(!(data.events||[]).length)events.append(el('p','Nenhuma reunião vinculada.','ops-muted'));if(canWriteCalendar())events.append(button('+ Agendar reunião',()=>eventEditor(undefined,{leadId:lead.id,title:'Reunião com '+lead.name,attendees:lead.email?[{email:lead.email}]:[]}),'ops-quiet'));body.append(events);const transcripts=el('section',undefined,'ops-transcript-section');transcripts.append(el('h4','Transcrições no histórico'));for(const row of data.transcripts||[]){const details=el('details',undefined,'ops-transcript-card');details.dataset.transcriptId=row.id;details.open=expanded.has(row.id);const summary=el('summary');summary.append(glyph('file'),el('strong',row.title||'Transcrição da reunião'),badge(row.status==='complete'?'Concluída':row.status==='failed'?'Revisar':'Em andamento',row.status==='complete'?'green':row.status==='failed'?'red':'blue'));details.append(summary,el('small',dateTime(row.createdAt),'ops-transcript-meta'),el('div',row.text||'Abra para consultar o texto.','ops-transcript-text'));bindTranscriptDetails(details,row);transcripts.append(details);}if((data.transcripts||[]).length)body.append(transcripts);}
  if(firstError)body.append(notice(firstError));
}
document.addEventListener('crm:lead-open',event=>{const lead=event.detail?.lead;if(lead?.id)void session().then(()=>loadLeadActivities(lead)).catch(()=>{});});
document.addEventListener('crm:lead-closed',clearLeadActivities);
function meetingUpdated(event){const detail=event.detail||{};if(openedLead&&(!detail.leadId||Number(detail.leadId)===Number(openedLead.id)))void refreshLeadActivities(true);for(const view of transcriptViews)if(view.target.isConnected&&(!detail.eventId||String(detail.eventId)===String(view.eventId)))void renderTranscripts(view.target,{eventId:view.eventId},undefined,true);}
document.addEventListener('crm:meeting-transcript-updated',meetingUpdated);
document.addEventListener('crm:meeting-updated',meetingUpdated);
let dataUpdateTimer;document.addEventListener('crm:data-updated',()=>{clearTimeout(dataUpdateTimer);dataUpdateTimer=setTimeout(()=>{if(document.hidden)return;const editing=panel=>panel?.root.contains(document.activeElement)&&document.activeElement.matches('input,textarea,select');if(panels.get('tasks')&&!panels.get('tasks').root.hidden&&!editing(panels.get('tasks')))void loadTasks(true);if(panels.get('calendar')&&!panels.get('calendar').root.hidden&&!editing(panels.get('calendar')))void loadCalendar(true);if(openedLead)void refreshLeadActivities();for(const view of transcriptViews)if(view.target.isConnected)void renderTranscripts(view.target,{eventId:view.eventId});void pollAlerts();},500);});
document.addEventListener('crm:permissions-changed',event=>{me=event.detail?.user||me;for(const dialog of dialogs)dialog.close();contextAt=0;tasksState.epoch++;tasksState.permissionEpoch++;tasksState.tasks=[];tasksState.alerts=[];panels.get('tasks')?.content.replaceChildren();calendarState.epoch++;calendarState.permissionEpoch++;calendarState.calendars=[];calendarState.events=[];calendarState.selected='';panels.get('calendar')?.content.replaceChildren();const leadPanel=document.getElementById('lead-operations-panel');if(leadPanel){delete leadPanel.dataset.signature;leadPanel.querySelector('.ops-lead-activity-body')?.replaceChildren();}if(openedLead)void refreshLeadActivities();for(const [key,permission]of [['tasks','tasks.view'],['calendar','calendar.view'],['company','company.view']])if(!can(permission))closeSection(key);const company=panels.get('company'),loading=company?.content.getAttribute('aria-busy')==='true';companyState.epoch++;companyState.attempt=undefined;materialRequests.clear();if(!can('company.view')||nativeCompany()||loading){companyState.profile={};companyState.files=[];companyState.dirty=false;company?.content.replaceChildren();company?.content.removeAttribute('aria-busy');if(can('company.view')&&company&&!company.root.hidden)void loadCompany();}else if(company&&!company.root.hidden){const form=document.getElementById('company-intelligence-form');if(form)readCompanyForm(form);renderCompany();}if(panels.get('tasks')&&!panels.get('tasks').root.hidden)void loadTasks(true);if(panels.get('calendar')&&!panels.get('calendar').root.hidden)void loadCalendar(true);void pollAlerts();});
document.addEventListener('crm:workspace-open',event=>{const id=event.detail?.id;for(const [key,panel]of panels)if(panel.root.id!==id){if(key==='company'&&companyState.dirty){const form=document.getElementById('company-intelligence-form');if(form)readCompanyForm(form);}panel.root.hidden=true;}});
window.openTaskCenter=openTaskCenter;window.closeTaskCenter=closeTaskCenter;window.openCalendarCenter=openCalendarCenter;window.closeCalendarCenter=closeCalendarCenter;window.openCompanyCenter=openCompanyCenter;window.closeCompanyCenter=closeCompanyCenter;
void session().then(async()=>{await loadContext();installAlertButton();void pollAlerts();clearInterval(alertTimer);alertTimer=setInterval(pollAlerts,60000);}).catch(()=>{});

