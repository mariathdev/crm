import { icon } from './icons.js';
import { openTeamCenter } from './team.js';
import { mountMfaPrompt, workspaceLoginUrl } from './auth-webauthn.js';
import { reauthenticate } from './session.js';
const make=(tag,text,className)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(className)e.className=className;return e;};
const button=(text,fn,className='')=>{const e=make('button',text,className);e.type='button';e.onclick=fn;return e;};
const field=(text,control,help)=>{const l=make('label',undefined,'ac-field');l.append(make('span',text),control);if(help)l.append(make('small',help));return l;};
const input=(type='text',placeholder='')=>{const e=make('input');e.type=type;e.placeholder=placeholder;return e;};
const titles={workspaces:['Contas de trabalho','Selecione a empresa em que deseja trabalhar.'],users:['Usuários conectados','Alterne entre identidades já autenticadas neste navegador.'],channels:['Números de WhatsApp','Vários canais, uma única visão de relacionamento.'],team:['Equipe e permissões','Convide pessoas e escolha os acessos de cada integrante.'],tracking:['UTMs e origem','Conecte suas páginas e formulários à origem registrada de cada lead.']};
const channelRead='channels.view|channels.manage';
const tabPermissions={channels:channelRead,team:'team.view',tracking:'tracking.view'};
let dialog,body,feedback,title,description,tab='workspaces',state={},epoch=0,busy=false,poll,renameDialog;
function can(permission){return permission.split('|').some(id=>typeof window.crmAccess?.can==='function'?window.crmAccess.can(id):Array.isArray(state.me?.permissions)&&state.me.permissions.includes(id));}
function permitted(node,permission){node.dataset.permission=permission;return node;}
function roleLabel(person){return person.roleLabel||({atendente:'Atendente',sdr:'SDR',comercial:'Comercial',closer:'Closer',administrador:'Administrador',gerente:'Gerente',regional:'Regional'}[person.jobRole])||'Integrante da equipe';}
async function api(path,method='GET',data,headers){const r=await fetch('/api'+path,{method,credentials:'same-origin',cache:'no-store',...(data!==undefined?{headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)}:{})});const result=await r.json();if(!r.ok)throw Object.assign(new Error(result.error||'Não foi possível concluir esta ação.'),{code:result.code});return result;}
function report(message='',error=false){feedback.textContent=message;feedback.hidden=!message;feedback.dataset.error=String(error);}
function init(){if(dialog)return;dialog=make('dialog',undefined,'account-center');dialog.id='account-center';dialog.setAttribute('aria-labelledby','account-center-title');const heading=make('div',undefined,'ac-heading');const text=make('div');title=make('h2');title.id='account-center-title';description=make('p',undefined,'ac-description');text.append(title,description);const close=button('',()=>dialog.close(),'ac-close');close.append(icon('x'));close.setAttribute('aria-label','Fechar central de contas');heading.append(text,close);const nav=make('div',undefined,'ac-tabs');nav.setAttribute('role','group');nav.setAttribute('aria-label','Seções da central de contas');for(const [id,label]of [['workspaces','Contas de trabalho'],['users','Usuários'],['channels','WhatsApp'],['team','Equipe e permissões'],['tracking','UTMs e origem']]){const b=button(label,()=>openAccountCenter(id));b.dataset.accountTab=id;if(id==='channels')b.dataset.permissionAny=channelRead.replaceAll('|',' ');else if(tabPermissions[id])permitted(b,tabPermissions[id]);nav.append(b);}feedback=make('p',undefined,'ac-feedback');feedback.setAttribute('role','status');feedback.hidden=true;body=make('div',undefined,'ac-body');dialog.append(heading,nav,feedback,body);document.body.append(dialog);dialog.addEventListener('close',()=>{if(dialog.open)return;epoch++;clearInterval(poll);renameDialog?.close();body.querySelectorAll('input[type=password]').forEach(e=>e.value='');});}
async function load(){const request=++epoch;body.setAttribute('aria-busy','true');report();try{const {user}=await api('/auth/me');if(request!==epoch||!dialog.open)return;state.me=user;if(tabPermissions[tab]&&!can(tabPermissions[tab]))tab='workspaces';if(tab==='workspaces')state.accounts=await api('/accounts');if(tab==='users'){state.connected=await api('/auth/connected');state.mfa=state.connected.mfaAvailable?await api('/auth/mfa/credentials'):null;}if(tab==='channels'){const catalog=await api('/channels?includeArchived=1');if(request!==epoch||!dialog.open)return;state.channelData=catalog;}if(tab==='tracking')state.tracking=await api('/tracking');if(request!==epoch||!dialog.open)return;render();return true;}catch(error){if(request===epoch){report(error.message,true);body.replaceChildren(button('Tentar novamente',load,'ac-secondary'));}}finally{if(request===epoch)body.removeAttribute('aria-busy');}}
function render(){title.textContent=titles[tab][0];description.textContent=titles[tab][1];for(const b of dialog.querySelectorAll('[data-account-tab]')){b.setAttribute('aria-pressed',String(b.dataset.accountTab===tab));b.hidden=Boolean(tabPermissions[b.dataset.accountTab])&&!can(tabPermissions[b.dataset.accountTab]);}body.replaceChildren();({workspaces:renderWorkspaces,users:renderUsers,channels:renderChannels,tracking:renderTracking})[tab]();}
function identitySymbol(name){const e=make('span',String(name||'FL').split(/\s+/).slice(0,2).map(word=>word[0]).join('').toUpperCase(),'ac-avatar');return e;}
function row(titleText,subtitle,{active=false,kind=''}={}){const e=make('article',undefined,'ac-row');e.dataset.active=String(active);const details=make('div',undefined,'ac-row-details');details.append(make('strong',titleText),make('small',subtitle));e.append(kind?icon(kind):identitySymbol(titleText),details);return e;}
async function mutate(action,success,control){
 if(busy)return false;
 const request=tab==='channels'?epoch:null;
 const current=()=>request===null||(request===epoch&&dialog.open&&tab==='channels');
 busy=true;if(control)control.disabled=true;report();
 try{
  await action();
  if(!current())return false;
  if(success)report(success);
  return true;
 }catch(error){
  if(current())report(error.message,true);
  return false;
 }finally{busy=false;if(control?.isConnected)control.disabled=false;}
}
async function switchAccount(path, data, workspaceId) {
  try {
    await api(path, 'POST', data);
    location.reload();
  } catch (error) {
    if (error.code !== 'mfa_reauthentication_required') throw error;
    location.assign(workspaceLoginUrl(workspaceId));
  }
}
function renderWorkspaces(){
  const data=state.accounts,current=data.currentWorkspaceId||state.me.workspaceId;
  const list=make('div',undefined,'ac-list');
  const workspaces=[...(data.workspaces||[])].sort((a,b)=>Number(b.id===current)-Number(a.id===current));
  for(const workspace of workspaces){
    const active=workspace.id===current;
    const subtitle=[workspace.memberName||workspace.userName||(active?state.me.name:''),roleLabel(active?{...state.me,...workspace}:workspace)];
    const item=row(workspace.name,subtitle.filter(Boolean).join(' · '),{active});
    item.append(active?make('span','Conta atual','ac-badge'):button('Acessar conta',event=>mutate(()=>switchAccount('/accounts/switch',{workspaceId:workspace.id},workspace.id),'',event.currentTarget),'ac-secondary'));
    list.append(item);
  }
  body.append(list);
  if(data.canCreate===false)return;
  const section=make('details',undefined,'ac-create-workspace');
  section.append(make('summary','Criar uma conta de trabalho'));
  const form=make('form',undefined,'ac-create-form'),name=input('text','Ex.: Minha empresa');
  name.required=true;name.maxLength=80;
  const submit=make('button','Criar conta','primary');submit.type='submit';
  form.append(field('Nome da conta',name),submit);
  form.onsubmit=async event=>{
    event.preventDefault();
    const ok=await mutate(()=>api('/accounts','POST',{name:name.value.trim()}),'Conta criada. Use “Acessar conta” para abrir.',submit);
    if(ok){await load();report('Conta criada. Escolha “Acessar conta” para entrar.');}
  };
  section.append(form);body.append(section);
}
function accountMfaPrompt(form, challenge, completed) {
  const parent = form.parentElement;
  if (!parent) return;
  form.hidden = true;
  const prompt = mountMfaPrompt(parent, challenge, {
    submitClass: 'primary', cancelClass: 'ac-secondary', before: form,
    onComplete: async result => {
      if (result.mfa) { prompt.remove(); accountMfaPrompt(form, result.mfa, completed); }
      else await completed(result);
    },
    onCancel: () => { prompt.remove(); form.hidden = false; form.querySelector('input')?.focus(); }
  });
}
function renderUsers() {
  const connected = state.connected;
  const canConnect = connected.canConnect !== false;
  const list = make('div', undefined, 'ac-list');
  for (const user of connected.accounts || []) {
    const active = user.id === connected.currentUserId;
    const item = row(user.name || user.email, [user.email,user.workspaceName,user.roleLabel].filter(Boolean).join(' · '), { active });
    item.append(active ? make('span', 'Usuário atual', 'ac-badge') : button('Usar esta conta', event =>
      mutate(() => switchAccount('/auth/switch-user', { userId: user.id }, user.workspaceId), '', event.currentTarget), 'ac-secondary'));
    list.append(item);
  }
  if (!list.children.length) list.append(make('p', 'Nenhuma outra identidade conectada.', 'ac-muted'));
  body.append(list);
  if (canConnect) renderConnectForm();
  if (connected.passwordChangeAvailable) renderPasswordChange();
  if (state.mfa) renderMfaCredentials();
  const footer = make('div', undefined, 'ac-signout');
  footer.append(button('Sair deste usuário', () => signOut(false), 'ac-danger'));
  if (canConnect) footer.append(button('Sair de todos os usuários', () => signOut(true), 'ac-text'));
  body.append(footer);
}
function renderPasswordChange() {
  const form = make('form', undefined, 'ac-create-form');
  const title = make('h3', 'Alterar senha');
  const current = input('password');
  current.required = true;
  current.maxLength = 256;
  current.autocomplete = 'current-password';
  const submit = make('button', 'Enviar código por e-mail', 'primary');
  submit.type = 'submit';
  form.append(title, field('Senha atual', current, 'Enviaremos um código ao e-mail desta conta.'), submit);
  const { id, workspaceId, role } = state.me;
  const headers = { 'X-User-Id': id, 'X-Workspace-Id': workspaceId };
  const openedAt = epoch;
  const active = () => openedAt === epoch && dialog.open && form.isConnected
    && state.me?.id === id && state.me?.workspaceId === workspaceId;
  form.addEventListener('submit', requestCode);
  body.append(form);

  async function requestCode(event) {
    event.preventDefault();
    const currentPassword = current.value;
    current.value = '';
    submit.disabled = true;
    report();
    try {
      await api('/auth/password-change/request', 'POST', { currentPassword }, headers);
      if (!active()) return;
      form.removeEventListener('submit', requestCode);
      showConfirmation();
    } catch (error) {
      if (active()) { report(error.message, true); current.focus(); }
    } finally {
      if (active()) submit.disabled = false;
    }
  }

  function showConfirmation() {
    const code = input('text');
    code.required = true;
    code.pattern = '[A-Za-z0-9_\\-]{24}';
    code.maxLength = 24;
    code.autocomplete = 'one-time-code';
    code.spellcheck = false;
    const password = input('password');
    const confirmation = input('password');
    for (const control of [password, confirmation]) {
      control.required = true;
      control.autocomplete = 'new-password';
      control.minLength = 12;
      control.maxLength = 256;
    }
    submit.textContent = 'Confirmar troca de senha';
    const change = async event => {
      event.preventDefault();
      if (password.value !== confirmation.value) {
        report('As senhas não coincidem. Confira os dois campos.', true);
        confirmation.focus();
        return;
      }
      const payload = { code: code.value, password: password.value };
      password.value = '';
      confirmation.value = '';
      submit.disabled = true;
      resend.disabled = true;
      report();
      try {
        await api('/auth/password-change/confirm', 'POST', payload, headers);
        if (active()) reauthenticate(workspaceId);
      } catch (error) {
        if (active()) { report(error.message, true); code.focus(); }
      } finally {
        if (active()) { submit.disabled = false; resend.disabled = false; }
      }
    };
    form.addEventListener('submit', change);
    const resend = button('Solicitar outro código', () => {
      form.removeEventListener('submit', change);
      form.replaceChildren(title, field('Senha atual', current), submit);
      submit.textContent = 'Enviar código por e-mail';
      form.addEventListener('submit', requestCode);
      report('Informe sua senha atual para enviar outro código. O anterior será substituído.');
      current.focus();
    }, 'ac-secondary');
    form.replaceChildren(title, field('Código enviado ao seu e-mail', code), field('Nova senha', password),
      field('Confirme a nova senha', confirmation, role === 'owner'
        ? 'A troca da senha do titular encerra as sessões da instalação.'
        : 'Após confirmar, entre de novo com sua nova senha.'), submit, resend);
    report('Código de confirmação enviado. Use-o nesta mesma sessão.');
    code.focus();
  }
}

function renderConnectForm() {
  const form = make('form', undefined, 'ac-create-form');
  const email = input('email', 'nome@empresa.com');
  email.autocomplete = 'username';
  email.required = true;
  const password = input('password', 'Senha deste usuário');
  password.autocomplete = 'current-password';
  password.required = true;
  const submit = make('button', 'Conectar usuário', 'primary');
  submit.type = 'submit';
  form.append(make('h3', 'Conectar outro usuário'), field('E-mail', email), field('Senha', password),
    make('p', 'Esta etapa autentica um usuário existente. Para convidar uma pessoa, use Equipe e permissões.', 'ac-muted'), submit);
  const completed = async () => {
    await load();
    report('Usuário conectado. Escolha “Usar esta conta” para alternar.');
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const payload = { email: email.value.trim(), password: password.value };
    password.value = '';
    await mutate(async () => {
      const result = await api('/auth/connect', 'POST', payload);
      if (result.mfa) accountMfaPrompt(form, result.mfa, completed);
      else await completed();
    }, '', submit);
  };
  body.append(form);
}
function renderMfaCredentials() {
  const form = make('form', undefined, 'ac-create-form');
  const password = input('password');
  password.autocomplete = 'current-password';
  password.required = true;
  const credentials = state.mfa.credentials;
  form.append(make('h3', 'Chaves de acesso'), field('Sua senha', password, 'Confirme sua senha para cadastrar ou revogar uma chave.'));
  const list = make('div', undefined, 'ac-list');
  const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
  for (const credential of credentials) {
    const enrolledAt = date.format(credential.createdAt);
    const details = 'Cadastrada em ' + enrolledAt + (credential.lastUsedAt ? ' · Usada em ' + date.format(credential.lastUsedAt) : '');
    const item = row('Chave de acesso', details, { kind: 'shield' });
    if (credentials.length > 1) {
      const revoke = button('Revogar chave', async event => {
        if (!password.reportValidity() || !confirm('Revogar esta chave e encerrar suas sessões?')) return;
        const payload = { id: credential.id, password: password.value };
        password.value = '';
        await mutate(async () => {
          const result = await api('/auth/mfa/revoke', 'POST', payload);
          accountMfaPrompt(form, result.mfa, () => reauthenticate(state.me.workspaceId));
        }, '', event.currentTarget);
      }, 'ac-danger');
      revoke.setAttribute('aria-label', 'Revogar chave cadastrada em ' + enrolledAt);
      item.append(revoke);
    }
    list.append(item);
  }
  const submit = make('button', 'Cadastrar outra chave', 'primary');
  submit.type = 'submit';
  submit.disabled = credentials.length >= 5;
  form.append(list, submit);
  form.onsubmit = async event => {
    event.preventDefault();
    const payload = { password: password.value };
    password.value = '';
    await mutate(async () => {
      const result = await api('/auth/mfa/register', 'POST', payload);
      accountMfaPrompt(form, result.mfa, async () => { await load(); report('Chave de acesso cadastrada.'); });
    }, '', submit);
  };
  body.append(form);
}
async function signOut(all){await mutate(async()=>{await api(all?'/auth/logout-all':'/auth/logout','POST');location.replace('/login');});}
const channelStates={online:'Conectado',offline:'Desconectado',demo:'Canal desabilitado',pairing:'Leia o QR Code',connecting:'Conectando',reconnecting:'Reconectando',conflict:'Número já conectado',archived:'Arquivado'};
function channels(){const data=state.channelData;const items=Array.isArray(data)?data:data?.channels||[];
 return data?.archiveOnly?items:items.filter(channel=>!channel.archived);}
function channelAction(label, action, handler, variant) {
 const control=button(label,handler,variant);
 control.dataset.channelAction=action;
 return control;
}
async function refreshChannels({id,action,message}){
 if(!dialog.open||tab!=='channels')return;
 const loaded=load(),request=epoch;
 if(!await loaded||request!==epoch||!dialog.open||tab!=='channels')return;
 const target=id&&body.querySelector(`[data-channel-id="${CSS.escape(id)}"]`);
 const control=target?.querySelector(`[data-channel-action="${action}"]`)
  ||target?.querySelector('[data-channel-action="rename"]')||body.querySelector('.ac-channel-create input');
 control?.focus();
 report(message);
 window.dispatchEvent(new Event('crm:channels-changed'));
}
function renderChannels(){
 const data=state.channelData,list=make('div',undefined,'ac-channel-grid'),historical=data?.archiveOnly===true;
 const manage=can('channels.manage')&&(!historical||data.canConfigure===true);
 for(const channel of channels()){
  const e=make('article',undefined,'ac-channel-card');e.dataset.state=channel.state;e.dataset.channelId=channel.id;
  const top=make('div',undefined,'ac-channel-top'),symbol=make('span',undefined,'ac-channel-symbol');symbol.append(icon('whatsapp'));
  top.append(symbol,make('span',channel.native&&channel.paused&&!channel.archived?'Pausado':channel.validation?'Validação':historical&&!channel.native&&channel.state==='offline'?'Pausado para migração':channelStates[channel.state]||channel.state,'ac-channel-status'));
  e.append(top,make('h3',channel.name||'WhatsApp Business'),make('p',channel.number?'+'+String(channel.number).replace(/^\+/,'')
    :channel.validation?'Transporte de validação':historical&&!channel.native?'Número histórico indisponível':'Número disponível após o pareamento','ac-channel-number'));
  const isDefault=channel.isDefault||channel.id===data.defaultChannelId;if(isDefault)e.append(make('span','Saída padrão','ac-badge'));
  if(historical&&channel.id===data.historicalDefaultChannelId)e.append(make('span','Saída padrão anterior','ac-badge'));
  if(manage&&!channel.archived&&(!historical||channel.native)){
   const buttons=permitted(make('div',undefined,'ac-channel-actions'),'channels.manage');
   if(!historical)buttons.append(button(channel.state==='online'?'Ver conexão':'Conectar',()=>pairChannel(channel.id),'primary'));
   buttons.append(channelAction('Renomear','rename',()=>renameChannel(channel),'ac-text'));
   if(channel.native)buttons.append(channelAction(channel.paused?'Retomar canal':'Pausar canal','pause',async event=>{
    if(await mutate(()=>api('/channels/'+channel.id,'PATCH',{paused:!channel.paused}),'',event.currentTarget)){
     await refreshChannels({id:channel.id,action:'pause',message:channel.paused?'Canal retomado.':'Canal pausado.'});
    }
   },'ac-text'));
   if(!historical&&(channel.state==='online'||['connecting','pairing','reconnecting'].includes(channel.state)))buttons.append(button('Desconectar',async event=>{if(await mutate(()=>api('/channels/'+channel.id+'/disconnect','POST',{}),'Número desconectado. O histórico foi preservado.',event.currentTarget)){await load();window.dispatchEvent(new Event('crm:channels-changed'));}},'ac-text'));
   if(!isDefault&&!channel.paused)buttons.append(channelAction('Usar como padrão','default',async event=>{
    if(await mutate(()=>api('/channels/'+channel.id,'PATCH',{isDefault:true}),'',event.currentTarget)){
     await refreshChannels({id:channel.id,action:'default',message:'Número definido como saída padrão.'});
    }
   },'ac-text'));
   buttons.append(channelAction('Arquivar','archive',async event=>{
    if(!confirm('Arquivar este número? Ele deixa de enviar e receber, mas o histórico e os leads ficam preservados.'))return;
    if(await mutate(()=>api('/channels/'+channel.id,'DELETE'),'',event.currentTarget)){
     await refreshChannels({id:channel.id,action:'archive',message:'Número arquivado.'});
    }
   },'ac-danger'));
   e.append(buttons);
  }
  list.append(e);
 }
 body.append(list);
 if(manage){
  const form=permitted(make('form',undefined,'ac-create-form ac-channel-create'),'channels.manage');form.append(make('h3',historical?'Cadastrar canal':'Conectar mais um número'));
  const name=input('text','Ex.: Comercial, Suporte ou Filial');name.required=true;name.maxLength=80;
  const submit=make('button','Adicionar número','primary');submit.type='submit';form.append(field('Nome para identificar este WhatsApp',name),submit);
  let command,submittedName;
  form.onsubmit=async event=>{
   event.preventDefault();if(!can('channels.manage')||busy)return;
   const currentName=name.value.trim();
   if(historical&&(!command||submittedName!==currentName)){command=crypto.randomUUID();submittedName=currentName;}
   let created;const ok=await mutate(async()=>{
    created=await api('/channels','POST',{name:currentName},command&&{'Idempotency-Key':command});
   },'',submit);
   if(ok){
    const id=created.channel?.id||created.id;
    if(historical)await refreshChannels({id,action:'rename',message:'Canal cadastrado.'});
    else{await load();window.dispatchEvent(new Event('crm:channels-changed'));await pairChannel(id);}
   }
  };
  body.append(form);
 }
 if(historical){
  const message=data.needsReview?'Concilie o catálogo histórico antes de reativar os números.'
    :channels().some(channel=>!channel.archived)?'Os números recuperados aguardam a homologação do pareamento.'
    :channels().length?'Os números arquivados estão disponíveis para consulta.':'Nenhum número histórico foi recuperado para esta conta.';
  if(channels().some(channel=>channel.native))body.append(make('p','O pareamento de canais aguarda homologação.','ac-muted'));
  if(!channels().some(channel=>channel.native)||channels().some(channel=>!channel.native))body.append(make('p',message,'ac-muted'));
 }else body.append(make('p','Todos os números desta conta compartilham o Inbox e as etapas do funil. Na conversa, escolha qual número usará para responder.','ac-muted'));
}
function renameChannel(channel){
 if(!can('channels.manage'))return;
 renameDialog?.close();
 const panel=make('dialog',undefined,'ac-rename');
 renameDialog=panel;
 const form=make('form'),heading=make('h2','Como identificar este número?');
 heading.id='account-channel-rename-title';
 panel.setAttribute('aria-labelledby',heading.id);
 const name=input('text','Ex.: Comercial ou Suporte');
 name.value=channel.name||'WhatsApp';name.maxLength=80;name.required=true;
 const save=make('button','Salvar nome','primary');save.type='submit';
 const actions=make('div',undefined,'ac-pair-actions');
 actions.append(button('Cancelar',()=>panel.close(),'ac-secondary'),save);
 form.append(heading,field('Nome do WhatsApp',name),actions);panel.append(form);document.body.append(panel);
 panel.addEventListener('close',()=>{if(renameDialog===panel)renameDialog=null;panel.remove();});
 form.onsubmit=async event=>{
  event.preventDefault();
  if(!panel.open||!can('channels.manage'))return;
  if(await mutate(()=>api('/channels/'+channel.id,'PATCH',{name:name.value.trim()}),'',save)&&panel.open){
   panel.close();
   await refreshChannels({id:channel.id,action:'rename',message:'Nome atualizado.'});
  }
 };
 panel.showModal();name.select();
}
let pairingDialog,pairingTimer,pairingVersion=0;
async function pairChannel(id){if(!can('channels.manage'))return;if(pairingDialog?.open)pairingDialog.close();const version=++pairingVersion;const panel=make('dialog',undefined,'ac-pairing');pairingDialog=panel;const heading=make('div',undefined,'ac-heading');const copy=make('div');copy.append(make('p','UM NOVO CANAL PARA SUA CONTA','ac-eyebrow'),make('h2','Conectar seu WhatsApp'));const close=button('',()=>panel.close(),'ac-close');close.append(icon('x'));close.setAttribute('aria-label','Fechar conexão do WhatsApp');heading.append(copy,close);const content=make('div',undefined,'ac-pairing-layout');const guide=make('div');const steps=make('ol');for(const text of ['Abra o WhatsApp no celular deste número.','Entre em Aparelhos conectados.','Toque em Conectar um aparelho e escaneie o código.'])steps.append(make('li',text));const status=make('p','Consultando a conexão…','ac-pair-status');status.setAttribute('role','status');const connect=button('Gerar QR Code',async()=>{connect.disabled=true;try{await api('/channels/'+id+'/connect','POST',{fresh:false});await refresh();}catch(error){status.textContent=error.message;}finally{connect.disabled=false;}},'primary');const fresh=button('Novo pareamento',async()=>{if(!confirm('Iniciar um novo pareamento deste número? O histórico do CRM será preservado.'))return;fresh.disabled=true;try{await api('/channels/'+id+'/connect','POST',{fresh:true});await refresh();}catch(error){status.textContent=error.message;}finally{fresh.disabled=false;}},'ac-secondary');const controls=make('div',undefined,'ac-pair-actions');controls.append(connect,fresh);guide.append(steps,status,controls);const frame=make('div',undefined,'ac-qr-frame');const image=make('img');image.width=240;image.height=240;image.alt='QR Code para conectar este WhatsApp';image.hidden=true;const placeholder=make('p','O QR Code deste número será exibido aqui.');frame.append(image,placeholder);content.append(guide,frame);panel.append(heading,content);document.body.append(panel);panel.addEventListener('close',()=>{pairingVersion++;clearInterval(pairingTimer);image.removeAttribute('src');panel.remove();if(dialog.open&&tab==='channels')void load();window.dispatchEvent(new Event('crm:channels-changed'));});panel.showModal();async function refresh(){try{const raw=await api('/channels/'+id+'?pairing=1');if(version!==pairingVersion||!panel.open)return;const channel=raw.channel||raw;status.textContent=channel.detail||channelStates[channel.state]||channel.state;image.hidden=!channel.qr;placeholder.hidden=Boolean(channel.qr);if(channel.qr)image.src=channel.qr;else{image.removeAttribute('src');placeholder.textContent=channel.state==='online'?'Número conectado. Seu histórico e suas novas mensagens vão aparecer no Inbox.':'O QR Code deste número será exibido aqui.';}connect.hidden=!['offline','demo'].includes(channel.state);connect.disabled=channel.state==='demo';fresh.hidden=!channel.savedSession||channel.state==='online';}catch(error){status.textContent=error.message;}}await refresh();pairingTimer=setInterval(refresh,2000);}
function renderTracking(){
 const tracking=state.tracking,manage=can('tracking.manage');const intro=make('div',undefined,'ac-note');intro.append(icon('trend'),make('p','Registre a origem em campos próprios, com primeira e última interação. O WhatsApp não envia UTMs por conta própria: a página, o formulário ou seu integrador precisa encaminhá-las.'));body.append(intro);
 if(manage){
  const endpoint=permitted(make('div',undefined,'ac-tracking-endpoint'),'tracking.manage');endpoint.append(make('span','POST · URL de captura','ac-eyebrow'));const url=input('text');url.value=tracking.url||'';url.readOnly=true;url.setAttribute('aria-label','URL de captura de origem');const copy=button('Copiar URL',async()=>{try{await navigator.clipboard.writeText(url.value);report('URL copiada.');}catch{url.select();report('Selecione e copie a URL exibida.');}},'ac-secondary');const row=make('div',undefined,'ac-copy-row');row.append(url,copy);endpoint.append(row);if(tracking.localOnly)endpoint.append(make('p','Esta URL é local. Para receber de páginas e ferramentas externas, configure um domínio HTTPS que encaminhe para esta instalação.','ac-muted'));else endpoint.append(make('p','Use esta URL no servidor da página ou no integrador que recebe o formulário. O token desta URL autoriza a captura; mantenha-o privado.','ac-muted'));body.append(endpoint);
 }else body.append(make('p','A URL privada de captura é gerenciada pelas pessoas com permissão para configurar a origem dos leads.','ac-muted'));
 const example=make('details',undefined,'ac-tracking-example');example.open=true;example.append(make('summary','Dados enviados pela página ou formulário'));const code=make('pre',JSON.stringify(tracking.example||{},null,2));example.append(code);body.append(example);
 if(manage&&can('integrations.manage|settings.manage')){
  const form=permitted(make('form',undefined,'ac-create-form'),'tracking.manage');form.dataset.permissionAny='integrations.manage settings.manage';form.append(make('h3','URL pública desta instalação'));const base=input('url','https://crm.suaempresa.com.br');base.value=tracking.publicBaseUrl||'';const submit=make('button','Salvar domínio público','primary');submit.type='submit';form.append(field('Domínio HTTPS',base,'O domínio precisa encaminhar as requisições para este CRM. Este campo não cria hospedagem nem túnel.'),submit);form.onsubmit=async event=>{event.preventDefault();if(!can('tracking.manage')||!can('integrations.manage|settings.manage'))return;if(await mutate(()=>api('/workflow-settings','PUT',{webhookBaseUrl:base.value.trim()}),'Domínio atualizado.',submit)){await load();report('Domínio atualizado nas URLs das integrações.');}};body.append(form);
 }else{
  const domain=make('div',undefined,'ac-note'),copy=make('div');copy.append(make('strong','Domínio público desta instalação'),make('p',tracking.publicBaseUrl||'Domínio público ainda não configurado.'));domain.append(icon('plug'),copy);body.append(domain);
 }
 if(manage){const rotate=permitted(button('Renovar URL de captura',async event=>{if(!can('tracking.manage')||!confirm('Renovar a URL? A URL anterior deixará de aceitar novas capturas. Atualize suas páginas e integrações depois.'))return;if(await mutate(()=>api('/tracking/rotate','POST',{}),'URL renovada.',event.currentTarget)){await load();report('URL renovada. Atualize as integrações que usavam a URL anterior.');}},'ac-danger'),'tracking.manage');body.append(rotate);}
}
export async function openAccountCenter(nextTab='workspaces'){
 if(nextTab==='team'){
  clearInterval(poll);if(dialog?.open)dialog.close();
  try{state.me=(await api('/auth/me')).user;if(can('team.view')){await openTeamCenter();return;}}catch(error){init();if(!dialog.open)dialog.showModal();report(error.message,true);return;}
  await openAccountCenter('workspaces');report('Seu acesso não permite visualizar a equipe desta empresa.',true);return;
 }
 init();tab=typeof nextTab==='string'&&titles[nextTab]?nextTab:'workspaces';if(!dialog.open)dialog.showModal();title.textContent=titles[tab][0];description.textContent=titles[tab][1];clearInterval(poll);await load();
 if(tab==='channels'&&!state.channelData?.archiveOnly)poll=setInterval(async()=>{
  if(!dialog.open||tab!=='channels'||pairingDialog?.open||busy)return;
  const request=epoch;
  try{
   const catalog=await api('/channels');
   if(request!==epoch||!dialog.open||tab!=='channels'||document.activeElement?.tagName==='INPUT')return;
   state.channelData=catalog;render();
  }catch{}
 },5000);
}
window.openAccountCenter=openAccountCenter;
document.addEventListener('crm:audience-changing', () => {
  if (dialog?.open && tab === 'users') epoch++;
});
document.addEventListener('crm:permissions-changed',()=>{
 renameDialog?.close();
 if(tab!=='channels')return;
 epoch++;
 state.channelData=null;
 clearInterval(poll);
 if(pairingDialog?.open)pairingDialog.close();
 if(!dialog?.open)return;
 body.replaceChildren();
 if(!can(channelRead))dialog.close();
 else void openAccountCenter('channels');
});
