import { csvCell } from './csv.js';

const dialog=document.querySelector('#contact-tools');
const status=dialog.querySelector('[role=status]');
const task = dialog.querySelector('#contact-task');
const messageOptions = dialog.querySelector('#contact-message');
const form = dialog.querySelector('form');
const taskNames = {create:'Cadastrar lead', import:'Importar contatos', export:'Exportar contatos e conversas', ranking:'Consultar anúncios'};
let dialogSession = 0;
let formRevision = 0;
const taskResults = new Map();
let exportController;
function cancelExport() { exportController?.abort(); exportController=undefined; }
function clearDialog() {
  dialogSession++;
  taskResults.clear();
  cancelExport();
  form.reset();
  messageOptions.open = false;
  dialog.querySelector('[type=file]').value = '';
  dialog.querySelector('[name=numero]').replaceChildren();
  dialog.querySelector('#ad-results').replaceChildren();
  status.textContent = '';
}
dialog.addEventListener('close', clearDialog);
for (const event of ['crm:permissions-changed','crm:permissions-invalidated','crm:archived-email-updated','crm:audience-changing']) {
  document.addEventListener(event, () => { cancelExport(); if (event !== 'crm:archived-email-updated' && dialog.open) dialog.close(); });
}
async function api(path,body,signal){
  const response=await fetch('/api/'+path,{cache:'no-store',signal,
    ...(body&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'Falha na operação.');
  return data;
}
function offerDownload(body, type, name) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadContact(leadId, signal, isCurrent) {
  const { rows } = await api('contact-tools?' + new URLSearchParams({ leadId }), undefined, signal);
  if (signal.aborted || !isCurrent()) return;
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.lead_id !== leadId) {
    throw new Error('O arquivo não corresponde ao contato selecionado.');
  }
  offerDownload(JSON.stringify(rows, null, 2), 'application/json', 'contato-' + leadId + '.json');
}

export function parseCsv(text){
  text=text.replace(/^\uFEFF/,'');
  const sep=text.split(/\r?\n/)[0].includes(';')?';':',';
  const rows=[];let row=[],cell='',quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'){if(quoted&&text[i+1]==='"'){cell+='"';i++;}else quoted=!quoted;}
    else if(!quoted&&c===sep){row.push(cell);cell='';}
    else if(!quoted&&c==='\n'){row.push(cell.replace(/\r$/,''));rows.push(row);row=[];cell='';}
    else cell+=c;
  }
  if(quoted)throw Error('Aspas incompletas no CSV.');
  if(cell||row.length){row.push(cell.replace(/\r$/,''));rows.push(row);}
  const keys=(rows.shift()||[]).map(k=>k.trim().toLowerCase());
  return rows.filter(r=>r.some(Boolean)).map(r=>Object.fromEntries(keys.map((k,i)=>[k,r[i]||''])));
}
function reportTask(name, message) {
  taskResults.set(name, message);
  if (task.value === name) status.textContent = message;
}
function showTask() {
  formRevision++;
  cancelExport();
  for (const section of dialog.querySelectorAll('[data-task]')) section.hidden = section.dataset.task !== task.value;
  status.textContent = task.options.length ? taskResults.get(task.value) || '' : 'Nenhuma tarefa disponível para este perfil.';
}
function updateSaveLabel() {
  form.querySelector('[data-action=create]').textContent = messageOptions.open && form.elements.mensagem.value.trim() ? 'Salvar e enviar mensagem' : 'Salvar lead';
}
task.onchange = showTask;
form.addEventListener('input', () => { formRevision++; reportTask('create',''); });
dialog.querySelector('[type=file]').addEventListener('change', () => reportTask('import',''));
messageOptions.ontoggle = updateSaveLabel;
form.elements.mensagem.oninput = updateSaveLabel;
document.querySelector('#open-contact-tools').onclick=async()=>{
  const session = ++dialogSession;
  const access = window.crmAccess;
  task.replaceChildren();
  for (const section of dialog.querySelectorAll('[data-task]')) {
    const allowed = section.dataset.permission.split(' ').every(permission => access?.can(permission))
      && (!section.dataset.permissionAny || access?.canAny(section.dataset.permissionAny));
    if (allowed) task.add(new Option(taskNames[section.dataset.task], section.dataset.task));
  }
  task.parentElement.hidden = task.options.length < 2;
  showTask();
  updateSaveLabel();
  dialog.showModal();
  (task.value === 'create' ? form.elements.nome : dialog.querySelector('[data-task]:not([hidden]) button') || dialog.querySelector('[data-close]')).focus();
  const select=dialog.querySelector('[name=numero]');select.replaceChildren();
  if(access?.can('inbox.reply')&&access.can('leads.create')&&access.canAny('leads.view','inbox.view'))try{
    const data=await api('channels');
    if (session !== dialogSession || !dialog.open) return;
    for(const channel of data.channels.filter(c=>c.state==='online'))select.add(new Option(channel.name+' · '+(channel.number||channel.account||''),channel.id,false,channel.id===data.defaultChannelId));
  }catch(error){if(session===dialogSession && dialog.open)reportTask('create',error.message);}

};
dialog.querySelector('[data-close]').onclick=()=>dialog.close();
async function runAction(btn){
  if (btn.disabled) return;
  const session = dialogSession;
  const current = () => dialog.open && session === dialogSession;
  const submittedTask = task.value;
  const revision = formRevision;
  const op=btn.dataset.action;btn.disabled=true;reportTask(submittedTask,'');
  let requestedExport;
  try{
    if(op==='create'){
      const form=dialog.querySelector('form');if(!form.reportValidity())return;
      const {mensagem,numero,...contact}=Object.fromEntries(new FormData(form));
      const initialMessage=messageOptions.open && window.crmAccess?.can('inbox.reply')?mensagem?.trim():'';
      if(initialMessage&&(!numero||!contact.telefone))throw Error('Informe o telefone e selecione um WhatsApp conectado.');
      const {results:[lead]}=await api('contact-tools',{rows:[contact]});
      if (!current()) return;
      if(lead.erro)throw Error(lead.erro);
      if(initialMessage){
        try{await api('leads/'+lead.id,{body:initialMessage,channelId:numero});}
        catch(error){throw Error('Lead salvo. '+error.message);}
      }
      if (!current()) return;
      window.dispatchEvent(new Event('crm:lead-updated'));
      if (revision !== formRevision) {
        const identity = contact.nome || contact.telefone || contact.email;
        const result = initialMessage ? 'Lead salvo e mensagem enviada' : 'Lead salvo';
        reportTask(submittedTask, identity ? result + ' · ' + identity : result);
        return;
      }
      dialog.close();await window.crmOpenLead(lead.id);
    }else if(op==='import'){
      const file=dialog.querySelector('[type=file]').files[0];if(!file||file.size>2000000)throw Error('Selecione um arquivo de até 2 MB.');
      const raw=await file.text(),data=/\.json$/i.test(file.name)?JSON.parse(raw):parseCsv(raw),rows=Array.isArray(data)?data:data?.rows||data?.leads;
      if (!current()) return;
      if (!Array.isArray(rows) || !rows.length || rows.length>2000) throw Error('Selecione um arquivo com 1 a 2.000 contatos.');
      const {results}=await api('contact-tools',{rows});
      if (!current()) return;
      reportTask(submittedTask,results.filter(r=>r.status==='criado').length+' criados · '+results.filter(r=>r.status==='existente').length+' existentes. '+results.filter(r=>r.erro).map(r=>'Registro '+r.linha+' — '+r.erro).join('\n'));
      window.dispatchEvent(new Event('crm:lead-updated'));
    }else if(op==='csv'||op==='json'){
      cancelExport();
      requestedExport=exportController=new AbortController();
      const {rows,includesHistory}=await api('contact-tools',undefined,requestedExport.signal);
      if(requestedExport.signal.aborted||!dialog.open||!window.crmAccess?.can('dashboard.export'))return;
      let body;
      if(op==='json')body=JSON.stringify(rows,null,2);
      else{
        const contacts=['lead_id','nome','telefone','email'];
        const fields=includesHistory?['id','data','canal','canal_id','conta','direcao','autor','tipo_autor','assunto','texto','anexos']:[];
        const lines=[[...contacts,...fields].join(',')];
        for(const lead of rows){
          for(const message of lead.historico?.length?lead.historico:[{}]){
            const values=contacts.map(key=>lead[key]).concat(fields.map(key=>key==='anexos'&&message.anexos?.length?JSON.stringify(message.anexos):key==='anexos'?'':message[key]));
            lines.push(values.map(csvCell).join(','));
          }
        }
        body='\uFEFF'+lines.join('\r\n');
      }
      offerDownload(body, op==='json'?'application/json':'text/csv;charset=utf-8', 'leads.'+op);
    }else{
      const {rows}=await api('whatsapp-ad-ranking'),out=dialog.querySelector('#ad-results');if(!current())return;out.replaceChildren();
      if(!rows.length)reportTask(submittedTask,'Ainda não há anúncios identificados nas conversas acessíveis.');
      for(const r of rows){const line=document.createElement('p');line.textContent=r.title+' (#'+r.id+') · '+r.leads+' leads · '+r.sales+' vendas · '+r.value.toLocaleString('pt-BR',{style:'currency',currency:'BRL'});out.append(line);}
    }
  }catch(error){if(current() && error.name!=='AbortError')reportTask(submittedTask,error.message);}
  finally{if(exportController===requestedExport)exportController=undefined;btn.disabled=false;}
}
dialog.onclick = event => {
  const control = event.target.closest('[data-action]');
  if (control && control.dataset.action !== 'create') void runAction(control);
};
form.onsubmit = event => { event.preventDefault(); void runAction(form.querySelector('[data-action=create]')); };
