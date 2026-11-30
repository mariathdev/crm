import { icon } from './icons.js';

// Permission decisions are always repeated by the server. This editor only previews them.
const el = (tag, text, cls) => { const node=document.createElement(tag); if(text!==undefined)node.textContent=text; if(cls)node.className=cls; return node; };
const button = (text, fn, cls='tc-button') => { const node=el('button',text,cls); node.type='button'; node.addEventListener('click',fn); return node; };
const symbol = name => { const node=el('span',undefined,'tc-symbol'); node.append(icon(name)); return node; };
const field = (text, control, help) => { const label=el('label',undefined,'tc-field');label.append(el('span',text),control);if(help)label.append(el('small',help));return label; };
const input = (type='text', placeholder='') => { const node=el('input');node.type=type;node.placeholder=placeholder;return node; };
const date = value => { const parsed=new Date(value); return value&&!Number.isNaN(parsed.valueOf())?parsed.toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'}):'—'; };
const normalized = value => String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('pt-BR');
const ids = values => new Set((Array.isArray(values)?values:[]).map(String));
let root,content,feedback,tabs,search,statusFilter,stats,inviteButton,mailButton,session,epoch=0,tab='people';
let state={members:[],invitations:[],catalog:[],groups:[],roles:[],presets:{},grantablePermissions:[],canManage:false,mailReadiness:null};
let editor,mailDialog,refreshTimer;
const invitationBusy=new Set();

async function api(path,method='GET',body) {
  const response=await fetch('/api'+path,{method,cache:'no-store',credentials:'same-origin',...(body!==undefined?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.error||'Não foi possível concluir esta ação. Tente novamente.');
  return data;
}
function report(text='',error=false) {if(!feedback)return;feedback.textContent=text;feedback.hidden=!text;feedback.dataset.error=String(error);}
function message(node,text='',error=false){node.textContent=text;node.hidden=!text;node.dataset.error=String(error);}
function roleLabel(id){return state.roles.find(role=>role.id===id)?.label||({admin:'Administrador',agent:'Atendente'}[id])||id||'Personalizado';}
function memberRole(member){return member.jobRole||(member.role==='admin'?'administrador':'atendente');}
function canUseInvitations(){return state.canManage&&state.invitationsAvailable!==false;}
function canReadMail(){return canUseInvitations()&&!state.mailReadiness?.synthetic&&state.grantablePermissions.includes('settings.view');}
function canEditMail(){return canReadMail()&&state.grantablePermissions.includes('settings.manage');}
function badge(text,tone='neutral'){const node=el('span',text,'tc-badge');node.dataset.tone=tone;return node;}
function avatar(name){return el('span',String(name||'?').trim().split(/\s+/).slice(0,2).map(word=>word[0]).join('').toUpperCase(),'tc-avatar');}
function actionIcon(label,name,fn,cls='tc-button'){const node=button('',fn,cls);node.append(icon(name),document.createTextNode(label));return node;}
function makeSelect(options,label){const node=el('select');node.setAttribute('aria-label',label);for(const [value,text]of options){const option=el('option',text);option.value=value;node.append(option);}return node;}

function init(){
  if(root)return;
  root=el('section',undefined,'team-workspace');root.id='team-workspace';root.hidden=true;root.setAttribute('aria-labelledby','team-title');
  const header=el('header',undefined,'tc-header'),heading=el('div');
  heading.append(el('p','PESSOAS CERTAS. ACESSOS NA MEDIDA.','tc-eyebrow'));
  const title=el('h1','Seu time, conectado.');title.id='team-title';
  heading.append(title,el('p','Uma equipe alinhada, com a autonomia e as permissões de cada pessoa.','tc-subtitle'));
  const actions=el('div',undefined,'tc-header-actions');
  mailButton=actionIcon('Envio de convites','send',openMailSettings,'tc-button tc-secondary');
  inviteButton=actionIcon('Convidar pessoa','users',()=>openMemberEditor(),'tc-button tc-primary');
  actions.append(mailButton,inviteButton);header.append(heading,actions);
  stats=el('div',undefined,'tc-stats');
  feedback=el('p',undefined,'tc-feedback');feedback.hidden=true;feedback.setAttribute('role','status');
  const panel=el('div',undefined,'tc-panel'),toolbar=el('div',undefined,'tc-toolbar');
  tabs=el('div',undefined,'tc-tabs');tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','Equipe e convites');
  for(const [value,label]of [['people','Pessoas'],['invitations','Convites']]){const node=button(label,()=>{tab=value;statusFilter.value='all';render();},'tc-tab');node.id='tc-tab-'+value;node.dataset.tab=value;node.setAttribute('role','tab');node.setAttribute('aria-controls','tc-list-content');node.addEventListener('keydown',event=>{if(!canUseInvitations()||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();tab=event.key==='Home'?'people':event.key==='End'?'invitations':tab==='people'?'invitations':'people';statusFilter.value='all';render();tabs.querySelector('[data-tab="'+tab+'"]').focus();});tabs.append(node);}
  const filters=el('div',undefined,'tc-filters'),searchLabel=el('label',undefined,'tc-search');search=input('search','Buscar por nome ou e-mail');search.setAttribute('aria-label','Buscar pessoas e convites');search.addEventListener('input',renderList);searchLabel.append(icon('search'),search);
  statusFilter=makeSelect([['all','Todos os status'],['active','Ativos'],['inactive','Sem acesso']],'Filtrar por status');statusFilter.addEventListener('change',renderList);filters.append(searchLabel,statusFilter);toolbar.append(tabs,filters);
  content=el('div',undefined,'tc-list-content');content.id='tc-list-content';content.setAttribute('role','tabpanel');
  panel.append(toolbar,content);
  const note=el('aside',undefined,'tc-security-note');note.append(symbol('shield'),el('p','Os acessos pertencem a esta conta de trabalho. A pessoa convidada cria a própria senha; você define o que ela pode ver e fazer.'));
  root.append(header,stats,feedback,panel,note);(document.querySelector('.workspace')||document.body).append(root);
}
function renderStats(){
  stats.replaceChildren();
  const middle=canUseInvitations()?['Convites pendentes',state.invitations.filter(invitation=>invitation.status==='pending').length,'Aguardando o primeiro acesso','send']:['Seus acessos liberados',(session?.permissions||[]).length,'Definidos pelo administrador','shield'];
  for(const [name,value,detail,glyph]of [['Pessoas com acesso',state.members.filter(person=>person.active).length,'Conectadas à sua operação','users'],middle,['Funções disponíveis',state.roles.length,'Com permissões personalizáveis','shield']]){const card=el('article',undefined,'tc-stat');const copy=el('div');copy.append(el('span',name),el('strong',String(value)),el('small',detail));card.append(copy,symbol(glyph));stats.append(card);}
}
function render(){
  if(!root)return;
  const invitationsAvailable=canUseInvitations();
  renderStats();inviteButton.hidden=!invitationsAvailable;mailButton.hidden=!canReadMail();
  if(!invitationsAvailable)tab='people';
  for(const node of tabs.children){const active=node.dataset.tab===tab;node.hidden=node.dataset.tab==='invitations'&&!invitationsAvailable;node.setAttribute('aria-selected',String(active));node.tabIndex=active?0:-1;node.textContent=node.dataset.tab==='people'?`Pessoas (${state.members.length})`:`Convites (${state.invitations.length})`;}
  const current=statusFilter.value;statusFilter.replaceChildren();
  for(const [value,label]of tab==='people'?[['all','Todos os status'],['active','Ativos'],['inactive','Sem acesso']]:[['all','Todos os status'],['pending','Pendentes'],['accepted','Aceitos'],['expired','Expirados'],['revoked','Revogados'],['failed','Falha no envio']]){const option=el('option',label);option.value=value;statusFilter.append(option);}statusFilter.value=[...statusFilter.options].some(option=>option.value===current)?current:'all';
  content.setAttribute('aria-labelledby','tc-tab-'+tab);renderList();
}
function matches(person){const query=normalized(search.value.trim());return !query||normalized(`${person.name} ${person.email} ${roleLabel(memberRole(person))}`).includes(query);}
function renderList(){
  content.replaceChildren();
  if(tab==='people')renderPeople();else renderInvitations();
}
function empty(title,copy,action){const node=el('div',undefined,'tc-empty');node.append(symbol(tab==='people'?'users':'send'),el('h2',title),el('p',copy));if(action)node.append(action);content.append(node);}
function renderPeople(){
  const filter=statusFilter.value,people=state.members.filter(person=>matches(person)&&(filter==='all'||(filter==='active'?person.active:!person.active)));
  if(!people.length){empty('Nenhuma pessoa encontrada',search.value?'Experimente buscar outro nome ou e-mail.':'Confira os filtros da lista.',canUseInvitations()&&!search.value?actionIcon('Convidar pessoa','users',()=>openMemberEditor(),'tc-button tc-primary'):null);return;}
  const table=el('table',undefined,'tc-table'),thead=el('thead'),heading=el('tr');
  for(const text of ['Pessoa','Função e permissões','Status','']){const th=el('th',text);th.scope='col';if(!text)th.append(el('span','Ações','tc-sr-only'));heading.append(th);}thead.append(heading);const tbody=el('tbody');
  for(const person of people){const row=el('tr');const identity=el('td'),personBox=el('div',undefined,'tc-person'),details=el('div');const name=el('div',undefined,'tc-person-name');name.append(el('strong',person.name||person.email));if(person.id===session?.id)name.append(badge('Você'));if(person.protectedOwner)name.append(badge('Responsável','blue'));details.append(name,el('span',person.email));personBox.append(avatar(person.name||person.email),details);identity.append(personBox);
    const role=el('td');role.dataset.label='Função';role.append(el('strong',roleLabel(memberRole(person)),'tc-role'),el('small',`${(person.permissions||[]).length} permissões liberadas`,'tc-table-detail'));
    const status=el('td');status.dataset.label='Status';status.append(badge(person.active?'Ativo':'Sem acesso',person.active?'green':'neutral'));
    const actions=el('td');actions.className='tc-row-actions';actions.append(button(state.canManage?'Editar acesso':'Ver permissões',()=>openMemberEditor(person),'tc-button tc-ghost'));row.append(identity,role,status,actions);tbody.append(row);
  }table.append(thead,tbody);content.append(table);
}
function renderInvitations(){
  const filter=statusFilter.value,list=state.invitations.filter(person=>matches(person)&&(filter==='all'||(filter==='failed'?person.deliveryStatus==='failed':person.status===filter)));
  if(!list.length){empty('O próximo talento começa por um convite',search.value||filter!=='all'?'Nenhum convite corresponde a esta busca.':'Defina a função e os acessos. A pessoa recebe um link para criar a senha e entrar.',state.canManage&&!search.value&&filter==='all'?actionIcon('Criar primeiro convite','send',()=>openMemberEditor(),'tc-button tc-primary'):null);return;}
  const listNode=el('div',undefined,'tc-invitations');
  const statuses={pending:['Pendente','amber'],accepted:['Aceito','green'],revoked:['Revogado','neutral'],expired:['Expirado','neutral']};
  for(const invitation of [...list].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt))){
    const row=el('article',undefined,'tc-invitation');const identity=el('div',undefined,'tc-person'),details=el('div');details.append(el('strong',invitation.name),el('span',invitation.email));identity.append(avatar(invitation.name),details);
    const meta=el('div',undefined,'tc-invitation-meta');meta.append(el('strong',roleLabel(invitation.jobRole)),el('small',`${(invitation.permissions||[]).length} permissões • Criado em ${date(invitation.createdAt)}`));
    const status=el('div',undefined,'tc-invitation-status');const [label,tone]=statuses[invitation.status]||['Pendente','amber'];status.append(badge(label,tone));
    if(invitation.status==='pending'){
      const capture=state.mailReadiness?.synthetic&&!state.mailReadiness.relay;
      const pendingLabel=capture?'Captura pendente':'E-mail ainda não enviado';
      const deliveryLabels={sent:`${capture?'Capturado em':'Enviado em'} ${date(invitation.lastSentAt)}`,
        failed:'Falha no envio de e-mail',uncertain:'Envio sem confirmação',sending:'Aguardando resposta do relay'};
      status.append(el('small',deliveryLabels[invitation.deliveryStatus]||pendingLabel));
      status.append(el('small',`Expira em ${date(invitation.expiresAt)}`));
    }
    const actions=el('div',undefined,'tc-invitation-actions');
    if(state.canManage&&['pending','expired'].includes(invitation.status)){
      const resend=button('Reenviar',()=>invitationAction(invitation,'resend'),'tc-button tc-ghost');
      resend.disabled=invitation.deliveryStatus==='sending';
      actions.append(resend,button('Revogar',()=>confirmRevoke(invitation),'tc-button tc-danger'));
    }
    row.append(identity,meta,status,actions);
    if(['failed','uncertain'].includes(invitation.deliveryStatus)&&invitation.deliveryError){
      row.append(el('p',invitation.deliveryError,'tc-delivery-error'));
    }
    listNode.append(row);
  }content.append(listNode);
}
async function load({silent=false}={}){
  const request=++epoch;if(!silent){root.setAttribute('aria-busy','true');report();}
  try{
    session=window.crmAccess?.user?.()||window.crmSessionUser?.()||session||await window.crmSessionReady;
    const [permissions,team]=await Promise.all([api('/permissions'),api('/team')]);
    const invitations=team.canManage&&team.invitationsAvailable!==false?await api('/team/invitations'):{invitations:[]};
    if(request!==epoch||root.hidden)return;
    state={...state,...permissions,...team,invitationsAvailable:team.invitationsAvailable!==false,invitations:Array.isArray(invitations)?invitations:invitations.invitations||[],mailReadiness:invitations.mail||null};
    render();
  }catch(error){if(request===epoch){report(error.message,true);if(!state.catalog.length){content.replaceChildren();empty('Não foi possível carregar a equipe','Verifique sua conexão e tente novamente.',button('Tentar novamente',()=>load(),'tc-button tc-primary'));}}}
  finally{if(request===epoch)root.removeAttribute('aria-busy');}
}
function modal(title,subtitle,cls=''){
  const panel=el('dialog',undefined,'team-dialog '+cls),header=el('div',undefined,'tc-dialog-heading'),copy=el('div');const heading=el('h2',title);heading.id='tc-modal-'+crypto.randomUUID();panel.setAttribute('aria-labelledby',heading.id);copy.append(heading,el('p',subtitle));const close=button('',()=>panel.close(),'tc-icon-button');close.append(icon('x'));close.setAttribute('aria-label','Fechar janela');header.append(copy,close);panel.append(header);document.body.append(panel);panel.addEventListener('close',()=>{panel.querySelectorAll('input[type=password]').forEach(node=>node.value='');panel.remove();});return panel;
}
function confirmRevoke(invitation){const panel=modal('Revogar este convite?',`${invitation.name} não poderá usar o link recebido para entrar nesta conta. Até lá, o acesso ainda não foi concedido.`,'tc-confirm-dialog');const actions=el('div',undefined,'tc-dialog-actions');actions.append(button('Manter convite',()=>panel.close(),'tc-button tc-secondary'),button('Revogar convite',async event=>{const control=event.currentTarget;control.disabled=true;try{if(await invitationAction(invitation,'revoke'))panel.close();}finally{if(panel.open)control.disabled=false;}},'tc-button tc-danger'));panel.append(actions);panel.showModal();}
async function invitationAction(invitation,action){
  if(invitationBusy.has(invitation.id))return false;invitationBusy.add(invitation.id);
  report();try{const result=await api('/team/invitations/'+encodeURIComponent(invitation.id)+(action==='resend'?'/resend':''),action==='resend'?'POST':'DELETE',action==='resend'?{}:undefined);await load({silent:true});const updated=result.invitation||result;if(action==='revoke'){report('Convite revogado. O link anterior não permite mais entrar.');return true;}const sent=updated.deliveryStatus==='sent';const capture=state.mailReadiness?.synthetic&&!state.mailReadiness.relay;const confirmation=capture?'Novo link capturado para homologação.':'Convite reenviado ao servidor de e-mail. A entrega na caixa de entrada depende do provedor.';report(sent?confirmation:updated.deliveryError||'O convite foi atualizado, mas o e-mail não foi enviado. Verifique o envio de convites.',!sent);return true;}catch(error){report(error.message,true);return false;}finally{invitationBusy.delete(invitation.id);}
}

function permissionEditor(person,{readOnly=false,protectedMember=false}={}){
  const grantable=ids(state.grantablePermissions),catalogIds=ids(state.catalog.map(item=>item.id));
  const originalRole=person?memberRole(person):'atendente',selected=ids(person?.permissions||(state.presets[originalRole]||[]).filter(id=>grantable.has(id)));
  const container=el('div',undefined,'tc-permission-editor'),toolbar=el('div',undefined,'tc-permission-heading'),copy=el('div');
  copy.append(el('h3','O que esta pessoa pode fazer?'),el('p','Marque os acessos necessários para a rotina dela.'));
  const all=button('Selecionar todos',()=>{const permitted=state.catalog.filter(item=>grantable.has(item.id));const every=permitted.every(item=>selected.has(item.id));for(const item of permitted)every?selected.delete(item.id):selected.add(item.id);sync();},'tc-button tc-ghost');all.disabled=readOnly||protectedMember||!grantable.size;toolbar.append(copy,all);container.append(toolbar);
  const guidance=el('p','Você só pode conceder permissões que possui. Os acessos bloqueados são definidos pelo administrador.','tc-permission-guidance');if(!readOnly&&!protectedMember)container.append(guidance);
  if(protectedMember){const note=el('p','O responsável pela conta mantém seus acessos protegidos. Nome e função podem ser atualizados.','tc-info-note');container.append(note);}
  const groups=state.groups.length?state.groups:[...new Set(state.catalog.map(item=>item.group))].map(id=>({id,label:id})),checkboxes=new Map(),counts=new Map();
  for(const group of groups){const items=state.catalog.filter(item=>item.group===group.id);if(!items.length)continue;const section=el('fieldset',undefined,'tc-permission-group'),legend=el('legend'),title=el('span',group.label),count=el('span',undefined,'tc-group-count');legend.append(title,count);counts.set(group.id,{count,items});section.append(legend);
    for(const item of items){const label=el('label',undefined,'tc-permission'),control=input('checkbox');control.value=item.id;control.checked=selected.has(item.id);control.disabled=readOnly||protectedMember||!grantable.has(item.id);control.addEventListener('change',()=>{control.checked?selected.add(item.id):selected.delete(item.id);sync();});const words=el('span',undefined,'tc-permission-copy');words.append(el('strong',item.label),el('small',item.description));label.append(control,words);if(!grantable.has(item.id)&&!readOnly&&!protectedMember){const lock=el('span','Restrito','tc-restricted');label.append(lock);}label.dataset.disabled=String(control.disabled);section.append(label);checkboxes.set(item.id,control);}container.append(section);
  }
  const summary=el('div',undefined,'tc-permission-summary'),summaryText=el('p'),profile=el('span',undefined,'tc-profile-state');summary.append(symbol('shield'),summaryText,profile);container.append(summary);
  let role=originalRole,onChange=()=>{};
  function sync(){for(const [id,control]of checkboxes)control.checked=selected.has(id);for(const {count,items}of counts.values())count.textContent=`${items.filter(item=>selected.has(item.id)).length}/${items.length}`;const permitted=state.catalog.filter(item=>grantable.has(item.id));all.textContent=permitted.length&&permitted.every(item=>selected.has(item.id))?'Desmarcar todos':'Selecionar todos';summaryText.textContent=`${[...selected].filter(id=>catalogIds.has(id)).length} de ${state.catalog.length} permissões liberadas`;const preset=ids(state.presets[role]);const same=preset.size===selected.size&&[...preset].every(id=>selected.has(id));profile.textContent=same?'Perfil padrão':'Perfil personalizado';profile.dataset.custom=String(!same);onChange();}
  sync();return {node:container,values:()=>[...selected],setRole(next){role=next;if(!protectedMember&&!readOnly){selected.clear();for(const value of state.presets[next]||[])if(grantable.has(value))selected.add(value);}sync();},setChange(fn){onChange=fn;},sync};
}

async function openMemberEditor(person){
  if(editor?.open){editor.focus();return;}if(!state.catalog.length)return;
  const isEdit=Boolean(person),readOnly=!state.canManage,protectedMember=Boolean(person?.protectedOwner);
  const panel=modal(isEdit?(readOnly?'Permissões da pessoa':'Editar pessoa e acessos'):'Convide alguém para o seu time',isEdit?'Função, identificação e permissões dentro desta conta de trabalho.':'Você define os acessos. A pessoa recebe um link e cria a própria senha.','tc-member-dialog');editor=panel;
  const form=el('form'),body=el('div',undefined,'tc-dialog-body'),identity=el('div',undefined,'tc-identity-fields');
  const name=input('text','Nome e sobrenome');name.name='name';name.required=true;name.maxLength=100;name.autocomplete='name';name.value=person?.name||'';name.readOnly=readOnly;
  const email=input('email','nome@empresa.com.br');email.name='email';email.required=true;email.maxLength=254;email.autocomplete='email';email.value=person?.email||'';email.readOnly=isEdit;
  const role=makeSelect([['','Selecione uma função'],...state.roles.map(item=>[item.id,item.label])],'Função desta pessoa');role.name='jobRole';role.required=true;role.value=isEdit?memberRole(person):'atendente';role.disabled=readOnly;
  identity.append(field('Nome completo *',name),field('E-mail *',email,isEdit?'O e-mail identifica o usuário e não pode ser alterado aqui.':'O convite será enviado para este endereço.'),field('Função na empresa *',role,'A função sugere um perfil. As caixas abaixo definem o acesso real.'));
  const permissions=permissionEditor(person,{readOnly,protectedMember});role.addEventListener('change',()=>permissions.setRole(role.value));
  const notices=el('div',undefined,'tc-invite-config-notice');notices.hidden=true;
  let mailReady=isEdit;
  async function refreshMailNotice(){if(isEdit)return;const text=el('p','Consultando o envio de e-mail…');notices.replaceChildren(symbol('send'),text);notices.hidden=false;
    try{
      const data=await api('/team/invitations');if(!panel.open)return;
      const readiness=state.mailReadiness=data.mail||null;
      mailReady=Boolean(readiness?.configured&&(readiness.synthetic||readiness.localOnly===false));
      if(readiness?.synthetic){text.textContent=readiness.relay?'Use um endereço .test. O relay desta homologação aceita e-mails localmente.':'Use um endereço .test. O link fica na captura privada da homologação local.';return;}
      text.textContent=mailReady?'O link de acesso será enviado por e-mail. O convite tem validade e pode ser revogado.':canEditMail()?'Configure o servidor de e-mail e o domínio HTTPS para enviar convites.':'O envio de convites precisa ser configurado por alguém com a permissão “Gerenciar configurações”.';
      if(!mailReady&&canEditMail())notices.append(button('Configurar envio',()=>openMailSettings(),'tc-button tc-ghost'));else if(!mailReady)notices.append(button('Atualizar status',refreshMailNotice,'tc-button tc-ghost'));
    }catch{mailReady=false;text.textContent=canEditMail()?'Não foi possível consultar o envio de e-mail. Verifique a configuração antes de convidar.':'Não foi possível verificar o envio de e-mail. Tente atualizar o status ou peça ao administrador para conferir a configuração.';notices.append(button('Atualizar status',refreshMailNotice,'tc-button tc-ghost'));}finally{if(panel.open)save.disabled=!mailReady;}}
  const active=input('checkbox');active.checked=person?.active!==false;active.disabled=readOnly||protectedMember;
  const activeLabel=el('label',undefined,'tc-active-toggle');activeLabel.append(active,el('span','Acesso ativo a esta conta'));
  body.append(identity,notices,permissions.node);if(isEdit)body.append(activeLabel);
  const status=el('p',undefined,'tc-feedback');status.hidden=true;status.setAttribute('role','status');
  const footer=el('div',undefined,'tc-editor-footer'),summary=el('p',undefined,'tc-submit-summary'),actions=el('div',undefined,'tc-dialog-actions');
  const save=el('button',isEdit?'Salvar alterações':'Enviar convite','tc-button tc-primary');save.type='submit';save.disabled=!mailReady;
  actions.append(button(readOnly?'Fechar':'Cancelar',()=>panel.close(),'tc-button tc-secondary'));if(!readOnly)actions.append(save);
  const updateSummary=()=>{summary.textContent=isEdit?'As alterações passam a valer nos próximos acessos à conta.':`Convite para ${roleLabel(role.value)} com ${permissions.values().length} permissões.`;};permissions.setChange(updateSummary);updateSummary();
  footer.append(summary,status,actions);form.append(body,footer);panel.append(form);
  let busy=false;form.addEventListener('submit',async event=>{event.preventDefault();if(busy||readOnly||!mailReady)return;if(!form.reportValidity())return;
    const payload={name:name.value.trim(),jobRole:role.value,permissions:permissions.values()};if(!payload.name){name.setCustomValidity('Informe o nome completo.');name.reportValidity();name.setCustomValidity('');return;}if(isEdit)payload.active=active.checked;else payload.email=email.value.trim();
    busy=true;save.disabled=true;save.textContent=isEdit?'Salvando…':'Enviando convite…';message(status);
    try{const result=await api(isEdit?'/team/'+encodeURIComponent(person.id):'/team/invitations',isEdit?'PATCH':'POST',payload);const invitation=result.invitation||result;
      if(!isEdit&&invitation.deliveryStatus!=='sent'){await load({silent:true});message(status,invitation.deliveryError||'O convite foi registrado, mas o e-mail não foi enviado. Verifique a configuração e reenvie na aba Convites.',true);save.textContent='Convite registrado';save.disabled=true;const existing=actions.querySelector('[data-view-invites]');if(!existing){const view=button('Ver convites',()=>{panel.close();tab='invitations';render();},'tc-button tc-secondary');view.dataset.viewInvites='true';actions.prepend(view);}return;}
      panel.close();if(!isEdit)tab='invitations';await load({silent:true});
      const capture=state.mailReadiness?.synthetic&&!state.mailReadiness.relay;
      const inviteConfirmation=capture?`Convite de ${payload.name} capturado para homologação.`:`Convite de ${payload.name} enviado ao servidor de e-mail. A entrega na caixa de entrada depende do provedor.`;
      report(isEdit?'Dados e permissões atualizados.':inviteConfirmation);window.dispatchEvent(new CustomEvent('crm:team-changed'));
    }catch(error){message(status,error.message,true);save.disabled=false;save.textContent=isEdit?'Salvar alterações':'Enviar convite';}
    finally{busy=false;}
  });panel.showModal();name.focus();
  if(!isEdit){void refreshMailNotice();window.addEventListener('crm:mail-settings-changed',refreshMailNotice);panel.addEventListener('close',()=>window.removeEventListener('crm:mail-settings-changed',refreshMailNotice),{once:true});}
}

async function openMailSettings(){
  if(mailDialog?.open){mailDialog.focus();return;}if(!canReadMail())return;
  const panel=modal('Envio de convites','Conecte seu servidor de e-mail para convidar pessoas com a identidade da sua empresa.','tc-mail-dialog');mailDialog=panel;
  const loading=el('p','Carregando configuração…','tc-mail-loading');panel.append(loading);panel.showModal();
  try{const raw=await api('/mail/settings');if(!panel.open)return;loading.remove();renderMailForm(panel,raw.settings||raw);}
  catch(error){loading.textContent=error.message;loading.dataset.error='true';panel.append(button('Tentar novamente',()=>{panel.close();openMailSettings();},'tc-button tc-primary'));}
}
function renderMailForm(panel,settings){
  if(!canEditMail()){renderMailReadOnly(panel,settings);return;}
  const form=el('form'),body=el('div',undefined,'tc-dialog-body'),intro=el('div',undefined,'tc-mail-intro');intro.append(symbol('shield'),el('p','As credenciais ficam protegidas no servidor desta conta. A senha salva nunca é exibida de volta.'));
  const connection=el('div',undefined,'tc-mail-connection');const statusText=el('div');statusText.append(el('strong',settings.configured?'Servidor configurado':'Conecte seu servidor SMTP'),el('p',settings.verifiedAt?`Última validação: ${date(settings.verifiedAt)}`:'Use as informações fornecidas pelo seu serviço de e-mail.'));connection.append(badge(settings.verified?'Conexão validada':settings.configured?'Configurado':'Não configurado',settings.configured?'green':'amber'),statusText);
  const host=input('text','smtp.suaempresa.com.br');host.name='host';host.required=true;host.value=settings.host||'';host.autocomplete='off';
  const port=input('number','587');port.name='port';port.required=true;port.min='1';port.max='65535';port.value=settings.port||587;
  const security=makeSelect([['starttls','STARTTLS · porta 587'],['tls','TLS direto · porta 465']],'Segurança da conexão');security.value=settings.secure?'tls':'starttls';security.addEventListener('change',()=>{port.value=security.value==='tls'?465:587;});
  const username=input('text',settings.usernameMasked?`${settings.usernameMasked} · deixe vazio para manter`:'seu e-mail ou usuário SMTP');username.name='username';username.autocomplete='off';
  const password=input('password',settings.passwordConfigured?'Senha salva. Deixe em branco para manter.':'Senha ou senha de aplicativo');password.name='password';password.autocomplete='new-password';
  const fromName=input('text','Sua empresa');fromName.name='fromName';fromName.required=true;fromName.maxLength=100;fromName.value=settings.fromName||'';
  const fromEmail=input('email','convites@suaempresa.com.br');fromEmail.name='fromEmail';fromEmail.required=true;fromEmail.value=settings.fromEmail||'';
  const domain=input('url','https://crm.suaempresa.com.br');domain.name='publicBaseUrl';domain.required=true;domain.value=settings.publicBaseUrl||'';
  const grid=el('div',undefined,'tc-mail-grid');grid.append(field('Servidor SMTP *',host),field('Porta *',port),field('Segurança *',security),field('Usuário SMTP',username),field('Senha SMTP',password,'Use uma senha de aplicativo se o seu provedor exigir.'),field('Nome do remetente *',fromName),field('E-mail do remetente *',fromEmail));
  const publicDomain=field('Endereço público do CRM *',domain,'O link do convite abre neste domínio HTTPS. Ele precisa encaminhar para esta instalação.');publicDomain.classList.add('tc-full-width');grid.append(publicDomain);
  const status=el('p',undefined,'tc-feedback');status.hidden=true;status.setAttribute('role','status');
  const footer=el('div',undefined,'tc-editor-footer'),actions=el('div',undefined,'tc-dialog-actions');const save=el('button','Salvar e validar','tc-button tc-primary');save.type='submit';
  const verify=button('Testar conexão',()=>run('verify'),'tc-button tc-secondary');verify.disabled=!settings.configured;
  const send=button('Enviar e-mail de teste',()=>run('send'),'tc-button tc-secondary');send.disabled=!settings.configured;
  const testCopy=el('p',`O teste de envio vai para ${session?.email||'o e-mail do usuário conectado'}. A validação de conexão verifica o SMTP; o teste de envio verifica a aceitação da mensagem pelo provedor.`,'tc-test-copy');
  const tests=el('div',undefined,'tc-mail-tests');tests.append(verify,send);actions.append(button('Fechar',()=>panel.close(),'tc-button tc-ghost'),save);footer.append(status,actions);body.append(intro,connection,grid,tests,testCopy);form.append(body,footer);panel.append(form);
  let busy=false,dirty=false;form.addEventListener('input',()=>{dirty=true;verify.disabled=true;send.disabled=true;});form.addEventListener('change',()=>{dirty=true;verify.disabled=true;send.disabled=true;});
  async function run(kind){if(busy)return;if(kind==='save'&&!form.reportValidity())return;if(kind==='save'&&!/^https:\/\//i.test(domain.value.trim())){message(status,'Informe o endereço público do CRM com HTTPS.',true);domain.focus();return;}
    busy=true;for(const control of [save,verify,send])control.disabled=true;message(status,kind==='save'?'Salvando configuração…':kind==='verify'?'Validando a conexão com o servidor…':'Enviando mensagem de teste…');
    try{let result;
      if(kind==='save'){const payload={host:host.value.trim(),port:Number(port.value),secure:security.value==='tls',fromName:fromName.value.trim(),fromEmail:fromEmail.value.trim(),publicBaseUrl:domain.value.trim()};if(username.value.trim())payload.username=username.value.trim();if(password.value)payload.password=password.value;result=await api('/mail/settings','PUT',payload);settings=result.settings||result;password.value='';username.value='';password.placeholder='Senha salva. Deixe em branco para manter.';if(settings.usernameMasked)username.placeholder=`${settings.usernameMasked} · deixe vazio para manter`;dirty=false;message(status,'Configuração salva e conexão com o servidor SMTP validada.');window.dispatchEvent(new Event('crm:mail-settings-changed'));}
      else if(kind==='verify'){result=await api('/mail/test','POST',{});message(status,result.message||'Conexão com o servidor SMTP validada.');}
      else{result=await api('/mail/send-test','POST',{});message(status,result.message||'Mensagem de teste aceita pelo servidor de e-mail. Confira também a pasta de spam.');}
      if(kind==='save'||kind==='verify'){connection.firstElementChild.replaceWith(badge('Conexão validada','green'));statusText.firstElementChild.textContent='Servidor configurado';statusText.lastElementChild.textContent=`Conexão validada em ${date(settings.verifiedAt||new Date().toISOString())}`;}
    }catch(error){message(status,error.message,true);}finally{busy=false;if(panel.open){save.disabled=false;verify.disabled=dirty||!settings.configured;send.disabled=dirty||!settings.configured;}}
  }
  form.addEventListener('submit',event=>{event.preventDefault();run('save');});
}
function renderMailReadOnly(panel,settings){
  const body=el('div',undefined,'tc-dialog-body'),connection=el('div',undefined,'tc-mail-connection'),copy=el('div');
  copy.append(el('strong',settings.configured?'Servidor configurado':'Envio de convites não configurado'),el('p',settings.verifiedAt?`Última validação: ${date(settings.verifiedAt)}`:'A configuração precisa ser concluída por um administrador.'));
  connection.append(badge(settings.verified?'Conexão validada':settings.configured?'Configurado':'Não configurado',settings.configured?'green':'amber'),copy);body.append(connection);
  const details=el('dl',undefined,'tc-mail-details');
  for(const [label,value]of [['Servidor SMTP',settings.host],['Porta e segurança',settings.host?`${settings.port} · ${settings.secure?'TLS direto':'STARTTLS'}`:''],['Usuário SMTP',settings.usernameMasked],['Remetente',settings.sender||[settings.fromName,settings.fromEmail].filter(Boolean).join(' · ')],['Endereço público do CRM',settings.publicBaseUrl]]){const item=el('div');item.append(el('dt',label),el('dd',value||'Não configurado'));details.append(item);}
  const note=el('p','Seu acesso permite consultar esta configuração. Para alterá-la ou executar testes de e-mail, é necessário ter a permissão “Gerenciar configurações”.','tc-info-note');
  body.append(details,note);const footer=el('div',undefined,'tc-editor-footer'),actions=el('div',undefined,'tc-dialog-actions');actions.append(button('Fechar',()=>panel.close(),'tc-button tc-secondary'));footer.append(actions);panel.append(body,footer);
}

export async function openTeamCenter(){init();root.hidden=false;document.body.classList.add('team-studio-open');document.dispatchEvent(new CustomEvent('crm:workspace-open',{detail:{id:'team-workspace',title:'Equipe e permissões'}}));clearInterval(refreshTimer);await load();refreshTimer=setInterval(()=>{if(!root.hidden&&!editor?.open&&!mailDialog?.open)load({silent:true});},30000);}
export function closeTeamCenter(){if(!root)return;root.hidden=true;epoch++;clearInterval(refreshTimer);document.body.classList.remove('team-studio-open');if(editor?.open)editor.close();if(mailDialog?.open)mailDialog.close();}
window.openTeamCenter=openTeamCenter;window.closeTeamCenter=closeTeamCenter;
document.addEventListener('crm:workspace-open',event=>{if(event.detail?.id!=='team-workspace')closeTeamCenter();});
window.addEventListener('crm:session-ready',event=>{session=event.detail;});
document.addEventListener('crm:permissions-changed',event=>{
  const next=event.detail?.user;
  if(next)session=next;
  epoch++;
  if(editor?.open)editor.close();
  if(mailDialog?.open)mailDialog.close();
  const permissions=next?.permissions||[];
  state={...state,canManage:permissions.includes('team.manage'),grantablePermissions:permissions,invitations:[],mailReadiness:null};
  content?.replaceChildren();
  report();
  if(!root||root.hidden)return;
  if(!permissions.includes('team.view')){
    state.members=[];
    closeTeamCenter();
    return;
  }
  render();
  void load({silent:true});
});
